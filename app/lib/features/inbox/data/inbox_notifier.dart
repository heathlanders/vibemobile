import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/desktop_window.dart';
import '../../../core/providers.dart';
import '../../../core/reconnect.dart';
import '../../../core/token_store.dart';
import '../domain/inbox_item.dart';
import 'events_socket.dart';
import 'inbox_api.dart';

/// Test seams; the app uses the defaults.
final inboxApiFactoryProvider = Provider<InboxApi Function(Creds)>((_) => (c) => InboxApi(dioFor(c)));
final eventsConnectorProvider = Provider<EventsConnector>((_) => EventsSocket.connect);
/// The desktop window whose focus is reported; null (the default) on the phone, which uses
/// the app lifecycle. `main` overrides it on Windows and Linux.
final inboxWindowProvider = Provider<DesktopWindow?>((_) => null);
final inboxBackoffProvider = Provider<Duration Function(int)>((_) => (a) => backoffDelay(a));

/// The open rows, newest first, as the daemon last told us.
class InboxState {
  const InboxState({this.items = const [], this.loaded = false, this.offline = false, this.snoozed = const []});
  final List<InboxItem> items;

  /// Rows hidden by a snooze still running; the Inbox shows them behind a count.
  final List<InboxItem> snoozed;

  /// The first fetch has landed (before it, the list is just empty, not "nothing").
  final bool loaded;

  /// The daemon is unreachable; [items] is the last known list.
  final bool offline;

  int get unread => items.where((i) => i.isUnread).length;

  /// Sessions with an open row: they need a look.
  Set<String> get sessionsNeedingYou => {for (final i in items) if (i.targetKind == 'session') i.targetId};

  InboxState copyWith({List<InboxItem>? items, bool? loaded, bool? offline, List<InboxItem>? snoozed}) => InboxState(
        items: items ?? this.items,
        loaded: loaded ?? this.loaded,
        offline: offline ?? this.offline,
        snoozed: snoozed ?? this.snoozed,
      );
}

/// A live `/events` frame, as the notification bridge sees it. Never produced by the
/// initial fetch or a reconnect refetch, so those never raise toasts.
class InboxLive {
  const InboxLive.upsert(InboxItem this.item, {this.prev, required this.focused}) : id = null;
  const InboxLive.remove(String this.id, {this.prev, required this.focused}) : item = null;

  /// The row as the frame carried it (null for a remove).
  final InboxItem? item;

  /// The row as held before the frame (null: unknown until now). A row that was
  /// snoozed is held here with its `snoozedUntil`, so a wake-up is recognisable.
  final InboxItem? prev;

  /// Set for a remove.
  final String? id;

  /// Whether the app window had focus when the frame arrived.
  final bool focused;
}

/// Inbox repository and state in one: `GET /inbox?state=open`, then `/events` frames
/// on top (docs/protocols/inbox.md "Client behavior"). Reconnects with backoff and
/// refetches each time; reports window focus so the daemon can skip pushes.
class InboxNotifier extends Notifier<InboxState> {
  Creds? _creds;
  InboxApi? _api;
  EventsConnection? _conn;
  int _gen = 0;
  bool _focused = true;
  late final _Focus _observer = _Focus(_setFocus);
  bool _observing = false;
  StreamSubscription<bool>? _windowSub;
  int _focusEvents = 0; // window focus events seen since start, to drop a stale initial result
  final _live = StreamController<InboxLive>.broadcast(sync: true);

  /// The paired daemon, for the Inbox's own actions (null before [start]).
  Creds? get creds => _creds;

  /// Live frames, after they were applied to [state].
  Stream<InboxLive> get live => _live.stream;

  /// Rows last seen snoozed (they are not in [state]), by id.
  final _asleep = <String, InboxItem>{};

  @override
  InboxState build() {
    ref.onDispose(_stop);
    ref.onDispose(_live.close);
    return const InboxState();
  }

  /// Connect for [creds] (idempotent for the same creds; new creds start over).
  void start(Creds creds) {
    final c = _creds;
    if (c != null && c.baseUrl == creds.baseUrl && c.token == creds.token) return;
    final switched = c != null;
    _stop();
    if (switched) state = const InboxState();
    _creds = creds;
    _api = ref.read(inboxApiFactoryProvider)(creds);
    final window = ref.read(inboxWindowProvider);
    if (window != null) {
      // Desktop: the window's own focus (lifecycle states don't track it reliably). Unknown
      // until asked, so fail open.
      _focused = true;
      _focusEvents = 0;
      _windowSub = window.focusChanges.listen((f) {
        _focusEvents++;
        _setFocus(f);
      });
      unawaited(_initialFocus(window, _gen + 1));
    } else {
      final life = WidgetsBinding.instance.lifecycleState;
      _focused = life == null || life == AppLifecycleState.resumed;
      WidgetsBinding.instance.addObserver(_observer);
      _observing = true;
    }
    unawaited(_run(++_gen, creds));
  }

  Future<void> _initialFocus(DesktopWindow window, int gen) async {
    try {
      final events = _focusEvents;
      final focused = await window.isFocused();
      // An event that arrived while this was in flight is newer than the answer.
      if (_alive(gen) && events == _focusEvents) _setFocus(focused);
    } catch (_) {} // unknown: stay focused (fail open)
  }

  void _stop() {
    _gen++;
    _windowSub?.cancel();
    _windowSub = null;
    if (_observing) WidgetsBinding.instance.removeObserver(_observer);
    _observing = false;
    final conn = _conn;
    _conn = null;
    _creds = null;
    _api = null;
    _asleep.clear();
    if (conn != null) unawaited(conn.close().catchError((_) {}));
  }

  void _setFocus(bool focused) {
    if (_focused == focused) return;
    _focused = focused;
    try {
      _conn?.sendFocus(focused);
    } catch (_) {} // a dying socket: the next connect sends the current focus
  }

  bool _alive(int gen) => gen == _gen && ref.mounted;

  Future<void> _run(int gen, Creds creds) async {
    var attempt = 0;
    while (_alive(gen)) {
      EventsConnection? conn;
      StreamSubscription<Map<String, dynamic>>? sub;
      try {
        conn = await ref.read(eventsConnectorProvider)(creds);
        if (!_alive(gen)) {
          await conn.close();
          return;
        }
        // Frames that arrive while the list is fetching wait, then apply on top of it.
        final buffered = <Map<String, dynamic>>[];
        var ready = false;
        final closed = Completer<void>();
        void end() {
          if (!closed.isCompleted) closed.complete();
        }

        sub = conn.frames.listen((f) => ready ? _apply(f) : buffered.add(f), onError: (_) => end(), onDone: end);
        _conn = conn;
        conn.sendFocus(_focused);
        final rows = await _api!.listOpen();
        final asleep = await _listSnoozed(_api!);
        if (!_alive(gen)) return;
        _replace(rows, asleep);
        ready = true;
        buffered.forEach(_apply);
        attempt = 0;
        await closed.future;
      } catch (_) {
        // connect or fetch failed: fall through to the backoff
      }
      await sub?.cancel();
      final code = conn?.closeCode;
      if (identical(_conn, conn)) _conn = null;
      try {
        await conn?.close();
      } catch (_) {}
      if (!_alive(gen)) return;
      state = state.copyWith(offline: true);
      if (actionForCloseCode(code) == CloseAction.reauth) return; // token refused: retrying won't help
      await Future<void>.delayed(ref.read(inboxBackoffProvider)(attempt++));
    }
  }

  static List<InboxItem> _sorted(Iterable<InboxItem> items) => items.toList()..sort(compareInbox);

  /// The snoozed list only feeds a count: a failure leaves it empty rather than offline.
  static Future<List<InboxItem>> _listSnoozed(InboxApi api) async {
    try {
      return await api.listSnoozed();
    } catch (_) {
      return const [];
    }
  }

  void _replace(List<InboxItem> rows, List<InboxItem> asleep) {
    final now = DateTime.now();
    state = InboxState(
      items: _sorted(rows.where((r) => r.isOpen(now))),
      snoozed: _sorted(asleep.where((r) => r.doneAt == null && r.isSnoozed(now))),
      loaded: true,
    );
  }

  /// Keep the snoozed list in step with a frame: [item] (null = removed) replaces [id].
  void _putSnoozed(String id, InboxItem? item) {
    final keep = item != null && item.doneAt == null && item.isSnoozed(DateTime.now());
    if (!keep && !state.snoozed.any((i) => i.id == id)) return;
    state = state.copyWith(snoozed: _sorted([...state.snoozed.where((i) => i.id != id), if (keep) item]));
  }

  void _apply(Map<String, dynamic> frame) {
    switch (frame['t']) {
      case 'inbox.upsert':
        final item = InboxItem.tryParse(frame['item']);
        if (item == null) return;
        // A snoozed row leaves the open list; remember it so its wake-up is not "new".
        final prev = _find(item.id) ?? _asleep.remove(item.id);
        if (item.isSnoozed(DateTime.now())) _asleep[item.id] = item;
        _putSnoozed(item.id, item);
        _put(item);
        if (!_live.isClosed) _live.add(InboxLive.upsert(item, prev: prev, focused: _focused));
      case 'inbox.remove':
        final id = frame['id'];
        if (id is! String) return;
        final prev = _find(id) ?? _asleep.remove(id);
        _putSnoozed(id, null);
        _drop(id);
        if (!_live.isClosed) _live.add(InboxLive.remove(id, prev: prev, focused: _focused));
    }
  }

  /// Insert or replace by id; a row that is done or snoozed leaves the open list.
  void _put(InboxItem item) {
    if (!item.isOpen(DateTime.now())) return _drop(item.id);
    final cur = state.items.where((i) => i.id == item.id).firstOrNull;
    if (cur != null && item.updatedAt.isBefore(cur.updatedAt)) return; // an older copy arrived late
    state = state.copyWith(items: _sorted([...state.items.where((i) => i.id != item.id), item]));
  }

  void _drop(String id) {
    if (!state.items.any((i) => i.id == id)) return;
    state = state.copyWith(items: [...state.items.where((i) => i.id != id)]);
  }

  /// Refetch the open list now (pull to refresh). Offline when it fails.
  Future<void> refresh() async {
    final api = _api;
    if (api == null) return;
    final gen = _gen;
    try {
      final rows = await api.listOpen();
      final asleep = await _listSnoozed(api);
      if (!_alive(gen)) return;
      _replace(rows, asleep);
    } catch (_) {
      if (_alive(gen)) state = state.copyWith(offline: true);
    }
  }

  // --- actions: optimistic, rolled back when the call fails -----------------------

  /// Mark read. True on success, or when it was already read.
  Future<bool> markRead(String id) {
    final prev = _find(id);
    if (prev == null || !prev.isUnread) return Future.value(prev != null);
    return _act(id, prev.copyWith(readAt: DateTime.now()), (api) => api.read(id));
  }

  Future<bool> done(String id) => _act(id, null, (api) => api.done(id));

  Future<bool> snooze(String id, DateTime until) => _act(id, null, (api) => api.snooze(id, until));

  /// Done for each of [ids] (FYI's Clear all; the daemon has no bulk route). True when every
  /// call held; a failed one is back in the list.
  Future<bool> doneAll(Iterable<String> ids) async {
    final results = await Future.wait([for (final id in ids.toList()) done(id)]);
    return results.every((ok) => ok);
  }

  InboxItem? _find(String id) => state.items.where((i) => i.id == id).firstOrNull;

  /// Apply [next] (null = remove) at once, then call the daemon. A 404 means the row was
  /// purged: it stays gone. Any other failure restores the row (unless a newer frame
  /// replaced it meanwhile) and returns false.
  Future<bool> _act(String id, InboxItem? next, Future<bool> Function(InboxApi) call) async {
    final api = _api;
    final prev = _find(id);
    if (api == null || prev == null) return false;
    if (next == null) {
      _drop(id);
    } else {
      state = state.copyWith(items: _sorted([...state.items.where((i) => i.id != id), next]));
    }
    try {
      if (!await call(api)) _drop(id);
      return true;
    } catch (_) {
      if (!ref.mounted) return false;
      final cur = _find(id);
      if (next == null ? cur == null : identical(cur, next)) {
        state = state.copyWith(items: _sorted([...state.items.where((i) => i.id != id), prev]));
      }
      return false;
    }
  }
}

final inboxProvider = NotifierProvider<InboxNotifier, InboxState>(InboxNotifier.new);

/// Reports app focus on the phone: resumed is focused; inactive, hidden and paused are not.
/// (Windows and Linux use [DesktopWindow] instead.)
class _Focus with WidgetsBindingObserver {
  _Focus(this._set);
  final void Function(bool) _set;

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) => _set(state == AppLifecycleState.resumed);
}
