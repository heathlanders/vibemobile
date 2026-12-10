import 'dart:async';
import 'dart:io' show Platform;
import 'dart:ui';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';

import '../../../core/desktop_window.dart';
import '../../../core/platform.dart';
import '../../../core/providers.dart';
import '../../../core/token_store.dart';
import '../../inbox/data/inbox_api.dart';
import '../../inbox/domain/inbox_item.dart';
import '../domain/inbox_push.dart';
import '../domain/push_note.dart';
import 'inbox_notes.dart';
import 'push_api.dart';

/// FCM wake-up → local notification with Allow/Deny or option buttons (ADR 0013, 0033).
///
/// The push is data-only `{type, inboxId, target, targetId}` (an old build's push is
/// `{type, sessionId}`); on receipt (main or background isolate) we fetch
/// `GET /inbox/:id` and the target's `/sessions/:id/pending` from the daemon and render
/// it locally, one notification per inbox row. Actions answer over REST without
/// opening the app. Prompt notifications are `VISIBILITY_SECRET`: never drawn on a
/// secure lock screen, so approving a shell command always needs an unlocked phone
/// (the plugin has no per-action setAuthenticationRequired).
///
/// On the desktop (no FCM) the same notifications are raised as toasts from live
/// `/events` frames (see [InboxNoteSink] and `InboxHost`).
class PushService {
  PushService._();

  /// The sink the inbox bridge drives (toasts and cancels).
  static final InboxNoteSink sink = _Sink();

  static final _local = FlutterLocalNotificationsPlugin();

  /// Per-session "is it on screen right now?" checks, registered by ChatScreen
  /// and the multi-chat grid (a chat under another route is mounted but not
  /// visible). A visible session's prompts are already on screen as a card, so
  /// they never notify.
  static final _visible = <String, Set<bool Function()>>{};

  static void registerVisible(String sessionId, bool Function() isVisible) =>
      (_visible[sessionId] ??= {}).add(isVisible);

  static void unregisterVisible(String sessionId, bool Function() isVisible) {
    final s = _visible[sessionId];
    s?.remove(isVisible);
    if (s != null && s.isEmpty) _visible.remove(sessionId);
  }

  static bool isVisible(String sessionId) =>
      WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed &&
      (_visible[sessionId]?.any((f) => f()) ?? false);

  /// Which requests the notifications on screen stand for (this isolate).
  static final registry = NoteRegistry();

  /// The open inbox row of a session and kind (`permission` or `question`), if the app
  /// holds one. Set by `InboxHost`, which owns the inbox state.
  static InboxItem? Function(String sessionId, String kind)? inboxRow;

  /// A prompt frame reached an attached-but-off-screen session (another chat or
  /// dir is open) while the app is in the foreground: the daemon sees a focused client
  /// and sends no push, so notify locally. When the session's inbox row is already
  /// known the note is that row's (`inboxNoteId`, so a later push or toast replaces it
  /// in place). Otherwise it is a row-less note under `stableNoteId(requestId)`; the
  /// row's own note cancels it when it appears (see [_show]), and a row removal or a
  /// button answer cancels it too.
  static Future<void> notifyPrompt(String sessionId, String? title, Map<String, dynamic> frame) async {
    // Desktop toasts come from `/events` (ADR 0033); a backgrounded phone gets the push.
    if (!isMobile || isVisible(sessionId)) return;
    final life = WidgetsBinding.instance.lifecycleState;
    if (life != null && life != AppLifecycleState.resumed) return;
    final isPermission = frame['t'] == 'permission_request';
    final pending = {
      'title': title,
      'permissions': isPermission ? [frame] : const [],
      'dialogs': isPermission ? const [] : [frame],
    };
    final kind = isPermission ? 'permission' : 'question';
    try {
      final row = inboxRow?.call(sessionId, kind);
      for (final n in buildNotes(kind, sessionId, pending)) {
        final requestId = NotePayload.decode(n.payload)?.requestId;
        if (row != null) {
          registry.shown(row.id, requestId);
          await _show(rowNote(row, detail: n));
        } else {
          if (requestId != null) registry.localNote(sessionId, requestId);
          await _show(n);
        }
      }
    } catch (e) {
      debugPrint('local prompt notify failed: $e');
    }
  }

  /// Another device answered (or it timed out): drop that prompt's notification.
  static Future<void> cancelPrompt(String requestId) async {
    try {
      registry.localGone(requestId);
      await _local.cancel(id: stableNoteId(requestId));
    } catch (e) {
      debugPrint('cancel prompt notify failed: $e');
    }
  }

  static void Function(String sessionId)? _onOpen;
  static String? _pendingOpen;

  /// Where a notification tap routes. A tap that arrives before the app wires
  /// this up (cold start) is held and delivered on assignment.
  static set onOpenSession(void Function(String sessionId)? f) {
    _onOpen = f;
    final held = _pendingOpen;
    if (f != null && held != null) {
      _pendingOpen = null;
      f(held);
    }
  }

  static void _open(String sessionId) {
    final f = _onOpen;
    if (f == null) {
      _pendingOpen = sessionId;
    } else {
      f(sessionId);
    }
  }

  static void Function(InboxItem item)? _onOpenItem;
  static InboxItem? _pendingItem;

  /// Where a tap on an inbox notification routes (the session, project Tasks, health,
  /// ...). Held until assigned, like [onOpenSession], so a cold-start tap routes after
  /// startup.
  static set onOpenItem(void Function(InboxItem item)? f) {
    _onOpenItem = f;
    final held = _pendingItem;
    if (f != null && held != null) {
      _pendingItem = null;
      f(held);
    }
  }

  static void _openItem(InboxItem item) {
    final f = _onOpenItem;
    if (f == null) {
      _pendingItem = item;
    } else {
      f(item);
    }
  }

  static Future<void> _tapInbox(InboxRef ref) async {
    final creds = await _creds();
    if (creds == null) return;
    await handleInboxTap(ref, api: InboxApi(dioFor(creds)), open: _openItem);
  }

  /// Wire FCM + local notifications. Called once from main(); fail-soft — a
  /// missing Firebase config must never keep the app from starting.
  static Future<void> init() async {
    if (!isMobile) {
      // Desktop (ADR 0015): no FCM. Local toasts only, raised from live `/events`
      // frames (ADR 0033); a tap opens the workspace tab.
      try {
        await _initLocal();
        await _handleLaunch();
      } catch (e) {
        debugPrint('local notify init failed: $e');
      }
      return;
    }
    try {
      await Firebase.initializeApp();
      FirebaseMessaging.onBackgroundMessage(_onBackgroundMessage);
      await _initLocal();
      FirebaseMessaging.onMessage.listen((m) {
        final id = m.data['sessionId'];
        if (id is String && isVisible(id)) return;
        unawaited(_handleMessage(m.data));
      });
      await _handleLaunch();
      await _local
          .resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>()
          ?.requestNotificationsPermission();
      FirebaseMessaging.instance.onTokenRefresh.listen((t) => unawaited(_register(t)));
      unawaited(registerToken());
    } catch (e) {
      debugPrint('push init failed: $e');
    }
  }

  /// A tap that launched the app: route it once the app has started.
  static Future<void> _handleLaunch() async {
    final launch = await _local.getNotificationAppLaunchDetails();
    final r = launch?.notificationResponse;
    if (launch?.didNotificationLaunchApp == true && r != null) unawaited(_onResponse(r, raise: false));
  }

  /// POST the current FCM token (startup, and right after pairing).
  static Future<void> registerToken() async {
    if (!isMobile) return; // desktop has no FCM token
    try {
      final t = await FirebaseMessaging.instance.getToken();
      if (t != null) await _register(t);
    } catch (e) {
      debugPrint('push token register failed: $e');
    }
  }

  static Future<void> _register(String token) async {
    final creds = await const TokenStore().read();
    if (creds == null) return; // unpaired — pairing calls registerToken()
    await PushApi(dioFor(creds)).registerToken(token);
  }

  static Future<void> _initLocal() async {
    await _initPlugin();
    await _ensureChannels();
  }

  /// Android: the four channels of ADR 0033, and drop the two of earlier builds.
  /// Idempotent; other platforms have no Android implementation and skip it.
  static Future<void> _ensureChannels() async {
    final android = _local.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
    if (android == null) return;
    for (final c in NoteChannel.values) {
      await android.createNotificationChannel(AndroidNotificationChannel(
        c.id,
        c.title,
        description: c.description,
        importance: _importance(c),
      ));
    }
    for (final id in legacyChannelIds) {
      await android.deleteNotificationChannel(channelId: id);
    }
  }

  static Importance _importance(NoteChannel c) => switch (c) {
        NoteChannel.approvals || NoteChannel.system => Importance.high,
        NoteChannel.tickets || NoteChannel.merges => Importance.defaultImportance,
      };

  static Future<void> _initPlugin() => _local.initialize(
        settings: const InitializationSettings(
          android: AndroidInitializationSettings('@mipmap/ic_launcher'),
          linux: LinuxInitializationSettings(defaultActionName: 'Open'),
          windows: WindowsInitializationSettings(
            appName: 'VibeMobile',
            appUserModelId: 'com.vibemobile.vibemobile',
            guid: '5b0f3c9e-8a4d-4f6e-9c2b-7d1e3a6f8b40',
          ),
        ),
        onDidReceiveNotificationResponse: _onResponse,
        onDidReceiveBackgroundNotificationResponse: onBackgroundNotificationResponse,
      );

  static Future<Creds?> _creds() => const TokenStore().read();

  /// Fetch what the session is waiting on and show it.
  static Future<void> _handleMessage(Map<String, dynamic> data) async {
    final d = PushData.parse(data);
    if (d == null) return;
    if (d.inboxId != null) return _handleInboxPush(d);
    // Old `{type, sessionId}` push (no inbox row): as before.
    final type = d.type;
    final sessionId = d.sessionId;
    if (type == 'system_alert') {
      await _show(systemAlertNote()); // nothing to fetch — the push carries no details
      return;
    }
    if (type == 'usage_reset') {
      await _show(usageResetNote());
      return;
    }
    if (sessionId == null) return;
    final creds = await _creds();
    if (creds == null) return;
    final pending = await PushApi(dioFor(creds)).pending(sessionId);
    if (pending == null) return;
    for (final n in buildNotes(type, sessionId, pending)) {
      await _show(n);
    }
  }

  /// A push that names an inbox row: show one notification for it (updating in place),
  /// or none (and drop one already shown) when the row is already done.
  static Future<void> _handleInboxPush(PushData d) async {
    final creds = await _creds();
    if (creds == null) return;
    final dio = dioFor(creds);
    final note = await noteForPush(d, inbox: InboxApi(dio), push: PushApi(dio), shown: registry);
    if (note == null) {
      await _cancelRow(d.inboxId!, d.sessionId);
    } else {
      await _show(note);
    }
  }

  static Future<void> _cancel(int id) async {
    try {
      await _local.cancel(id: id);
    } catch (e) {
      debugPrint('cancel notify failed: $e');
    }
  }

  /// Cancel a row's note and the row-less local notes of its requests.
  static Future<void> _cancelRow(String inboxId, String? sessionId) async {
    await _cancel(inboxNoteId(inboxId));
    for (final r in registry.clear(inboxId, sessionId: sessionId)) {
      await _cancel(stableNoteId(r));
    }
  }

  static Future<void> _show(PushNote n) async {
    // A row note replaces the row-less note a foreground prompt raised for its request.
    for (final id in supersededIds(n)) {
      await _cancel(id);
    }
    final c = n.channel;
    final payload = NotePayload.decode(n.payload);
    await _local.show(
      id: n.id,
      title: n.title,
      body: n.body,
      payload: n.payload,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          c.id,
          c.title,
          channelDescription: c.description,
          importance: _importance(c),
          priority: n.prompt ? Priority.high : Priority.defaultPriority,
          visibility: n.prompt ? NotificationVisibility.secret : NotificationVisibility.private,
          category: n.prompt ? AndroidNotificationCategory.message : AndroidNotificationCategory.status,
          onlyAlertOnce: true,
          styleInformation: BigTextStyleInformation(n.body),
          actions: [for (final (id, label) in n.actions) AndroidNotificationAction(id, label)],
        ),
        // Windows hands back only a button's `arguments`, so each carries the whole payload
        // with its action id inside (see NotePayload.action).
        windows: WindowsNotificationDetails(
          actions: [
            if (payload != null)
              for (final (id, label) in n.actions) WindowsAction(content: label, arguments: payload.withAction(id).encode()),
          ],
        ),
        linux: LinuxNotificationDetails(
          actions: [for (final (id, label) in n.actions) LinuxNotificationAction(key: id, label: label)],
        ),
      ),
    );
  }

  /// Body tap → open the target (and mark the row read); action tap → answer it over REST.
  static Future<void> _onResponse(NotificationResponse r, {bool raise = true}) async {
    final p = NotePayload.decode(r.payload);
    if (p == null) return;
    await routeNoteResponse(
      p,
      typedAsAction: r.notificationResponseType == NotificationResponseType.selectedNotificationAction,
      windows: Platform.isWindows,
      raise: raise,
      raiseWindow: raiseAppWindow,
      answer: () => answerFromAction(r),
      tapInbox: _tapInbox,
      openSession: _open,
    );
  }

  /// Send the answer an action maps to. Runs in either isolate.
  static Future<void> answerFromAction(NotificationResponse r) async {
    final p = NotePayload.decode(r.payload);
    if (p == null) return;
    final answer = answerFor(p, p.action ?? r.actionId);
    final creds = await _creds();
    if (answer == null || creds == null) return;
    final status = await sendAnswer(PushApi(dioFor(creds)), p.sessionId, answer);
    final noteId = p.inbox != null ? inboxNoteId(p.inbox!.id) : r.id;
    if (status == 410) {
      await _local.show(
        id: noteId ?? stableNoteId(p.requestId ?? p.sessionId),
        title: 'Expired',
        body: 'Request already timed out or was answered.',
        payload: NotePayload(sessionId: p.sessionId, kind: 'done', inbox: p.inbox).encode(),
        notificationDetails: NotificationDetails(
          android: AndroidNotificationDetails(
            NoteChannel.system.id,
            NoteChannel.system.title,
            channelDescription: NoteChannel.system.description,
            timeoutAfter: 10000,
          ),
        ),
      );
    } else {
      // Answered: a row-less local note of this request goes either way.
      if (p.requestId != null) {
        PushService.registry.localGone(p.requestId!);
        await _cancel(stableNoteId(p.requestId!));
      }
      if (p.inbox != null && status != null && status < 300) {
        // Other requests may still wait on this row: show the next one, cancel when none.
        final dio = dioFor(creds);
        final next = await noteAfterAnswer(p, inbox: InboxApi(dio), push: PushApi(dio), shown: PushService.registry);
        if (next == null) {
          await _cancelRow(p.inbox!.id, p.sessionId.isEmpty ? null : p.sessionId);
        } else {
          await _show(next);
        }
      } else if (noteId != null) {
        await _cancel(noteId);
      }
    }
  }
}

class _Sink implements InboxNoteSink {
  @override
  Future<void> cancel(String inboxId, {String? sessionId}) => PushService._cancelRow(inboxId, sessionId);

  @override
  Future<void> toast(InboxItem item) async {
    try {
      final creds = await PushService._creds();
      if (creds == null) return;
      final note = await noteForRow(item, push: PushApi(dioFor(creds)), shown: PushService.registry);
      if (note == null) {
        await PushService._cancel(inboxNoteId(item.id));
      } else {
        await PushService._show(note);
      }
    } catch (e) {
      debugPrint('toast failed: $e');
    }
  }
}

/// FCM data message while the app is backgrounded/killed (own isolate).
@pragma('vm:entry-point')
Future<void> _onBackgroundMessage(RemoteMessage m) async {
  DartPluginRegistrant.ensureInitialized();
  await Firebase.initializeApp();
  await PushService._initLocal();
  await PushService._handleMessage(m.data);
}

/// Action tapped with the app not in the foreground (plugin's own isolate).
@pragma('vm:entry-point')
Future<void> onBackgroundNotificationResponse(NotificationResponse r) async {
  DartPluginRegistrant.ensureInitialized();
  await PushService.answerFromAction(r);
}
