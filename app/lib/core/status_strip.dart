// Proposal 84 L5a: the status strip. A thin live band at the top of both shells, one
// segment per running run or agent that needs you, from data the app already has:
// running runs (polled, no new server push) and the Inbox's open session rows.
// Lab build only, and off under Compare: classic theme. Also drives the L5b Live
// Update notifications (features/notifications/data/live_updates.dart).
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../features/inbox/data/inbox_actions.dart' show inboxRunningRunsProvider;
import '../features/inbox/data/inbox_notifier.dart';
import '../features/inbox/domain/inbox_item.dart';
import '../features/inbox/presentation/inbox_nav.dart';
import '../features/notifications/data/live_updates.dart';
import '../features/runs/domain/run.dart';
import '../features/runs/presentation/run_detail_screen.dart';
import '../features/sessions/domain/session.dart';
import 'theme.dart';
import 'theme_controller.dart';
import 'token_store.dart';
import 'widgets.dart';

/// Whether the strip (and the Live Updates it drives) is on: the lab's new look only.
final stripEnabledProvider = Provider<bool>((ref) => ref.watch(labBuildProvider) && !ref.watch(useClassicThemeProvider));

/// How often the strip asks the daemon for running runs.
const stripPollEvery = Duration(seconds: 15);

enum StripState { running, needsYou }

/// One segment: a running run, or a session with an open Inbox row.
class StripEntry {
  const StripEntry({required this.targetKind, required this.targetId, required this.title, required this.state, this.done = 0, this.total = 0, this.item});

  /// `run` or `session`.
  final String targetKind;
  final String targetId;
  final String title;
  final StripState state;

  /// Finished and total steps (runs only; 0/0 for a session).
  final int done, total;

  /// The Inbox row that makes it need you; opening goes through it.
  final InboxItem? item;

  String get detail => state == StripState.needsYou ? 'Needs you' : (total > 0 ? 'Step ${(done + 1).clamp(1, total)} of $total' : 'Running');
}

const _unfinished = {'waiting', 'running', 'verifying'};

/// Runs first-class, then sessions needing you that are not a listed run's orchestrator;
/// needs-you segments lead.
List<StripEntry> stripEntries(List<RunSummary> runs, List<InboxItem> inbox) {
  final rows = {for (final i in inbox) if (i.targetKind == 'session' || i.targetKind == 'run') '${i.targetKind}:${i.targetId}': i};
  final orchestrators = {for (final r in runs) r.orchestratorSessionId};
  final all = [
    for (final r in runs)
      () {
        final item = rows['run:${r.id}'] ?? rows['session:${r.orchestratorSessionId}'];
        final open = r.stepCounts.entries.where((e) => _unfinished.contains(e.key)).fold(0, (a, e) => a + e.value);
        return StripEntry(
          targetKind: 'run',
          targetId: r.id,
          title: r.title,
          state: item == null ? StripState.running : StripState.needsYou,
          done: (r.total - open).clamp(0, r.total),
          total: r.total,
          item: item,
        );
      }(),
    for (final i in inbox)
      if (i.targetKind == 'session' && !orchestrators.contains(i.targetId))
        StripEntry(targetKind: 'session', targetId: i.targetId, title: inboxTitle(i), state: StripState.needsYou, item: i),
  ];
  return [...all.where((e) => e.state == StripState.needsYou), ...all.where((e) => e.state == StripState.running)];
}

/// "2 running · 1 needs you".
String stripSummary(List<StripEntry> entries) {
  final needs = entries.where((e) => e.state == StripState.needsYou).length;
  return '${entries.length - needs} running · $needs ${needs == 1 ? 'needs' : 'need'} you';
}

/// The daemon's running runs, polled every [stripPollEvery] while a strip is mounted.
class StripRunsNotifier extends Notifier<List<RunSummary>> {
  StripRunsNotifier(this.creds);
  final Creds creds;

  @override
  List<RunSummary> build() {
    final timer = Timer.periodic(stripPollEvery, (_) => _poll());
    ref.onDispose(timer.cancel);
    Future.microtask(_poll);
    return const [];
  }

  Future<void> _poll() async {
    if (!ref.mounted) return;
    try {
      final runs = await ref.read(inboxRunningRunsProvider)(creds);
      if (ref.mounted) state = runs;
    } catch (_) {} // keep the last list
  }
}

final stripRunsProvider = NotifierProvider.autoDispose.family<StripRunsNotifier, List<RunSummary>, Creds>(StripRunsNotifier.new);

final stripEntriesProvider = Provider.autoDispose.family<List<StripEntry>, Creds>(
  (ref, creds) => stripEntries(ref.watch(stripRunsProvider(creds)), ref.watch(inboxProvider).items),
);

Color stripColor(AppTokens t, StripState s) => s == StripState.needsYou ? t.needsYou : t.running;

/// Open what a segment points at: a needs-you row's target (session or run), else the run.
Future<void> openStripEntry(
  BuildContext context,
  Creds creds,
  StripEntry e, {
  required void Function(Session) openSession,
  List<Session> sessions = const [],
}) async {
  final item = e.item;
  if (item != null) {
    return openInboxTarget(context, creds, item, projects: const [], sessions: sessions, openSession: openSession);
  }
  await Navigator.of(context).push(sharedAxisRoute(RunDetailScreen(creds: creds, runId: e.targetId)));
}

/// [child] with the strip above it. The strip takes the top safe-area inset while it
/// shows, so [child] loses it then; the tree shape never changes, so [child] keeps state.
class StatusStripHost extends StatelessWidget {
  const StatusStripHost({super.key, required this.creds, required this.desktop, required this.onOpen, required this.child});
  final Creds creds;
  final bool desktop;
  final void Function(StripEntry) onOpen;
  final Widget child;

  @override
  Widget build(BuildContext context) => Consumer(builder: (context, ref, _) {
        final on = ref.watch(stripEnabledProvider);
        final shows = on && ref.watch(stripEntriesProvider(creds)).isNotEmpty;
        return Column(children: [
          if (on) StatusStrip(creds: creds, desktop: desktop, onOpen: onOpen) else const SizedBox.shrink(),
          Expanded(child: MediaQuery.removePadding(context: context, removeTop: shows, child: child)),
        ]);
      });
}

/// The band itself; nothing (zero height) when no run or agent is active. Keeps the
/// Live Update notifications in step with its segments while it is mounted.
class StatusStrip extends ConsumerStatefulWidget {
  const StatusStrip({super.key, required this.creds, required this.desktop, required this.onOpen});
  final Creds creds;
  final bool desktop;
  final void Function(StripEntry) onOpen;

  /// Phone band height: one tap target.
  static const phoneHeight = 48.0;
  static const desktopHeight = 28.0;

  @override
  ConsumerState<StatusStrip> createState() => _StatusStripState();
}

class _StatusStripState extends ConsumerState<StatusStrip> {
  LiveUpdates? _live;

  @override
  void initState() {
    super.initState();
    _live = ref.read(liveUpdatesProvider);
    ref.listenManual(stripEntriesProvider(widget.creds), (_, next) => _syncLive(next));
  }

  @override
  void dispose() {
    _live?.sync(const []);
    super.dispose();
  }

  void _syncLive(List<StripEntry> entries) {
    final live = _live;
    if (live == null || !mounted) return;
    final t = AppTokens.of(context);
    live.sync([
      for (final e in entries)
        if (e.targetKind == 'run')
          LiveRun(
            id: e.targetId,
            title: e.title,
            text: e.detail,
            done: e.done,
            total: e.total,
            color: stripColor(t, e.state).toARGB32(),
          ),
    ]);
  }

  void _sheet(List<StripEntry> entries) => showModalBottomSheet<void>(
        context: context,
        showDragHandle: true,
        builder: (sheet) => SafeArea(
          child: ListView(shrinkWrap: true, children: [
            ListTile(title: Text(stripSummary(entries), style: AppTokens.of(sheet).heading)),
            for (final e in entries)
              ListTile(
                leading: _Dot(color: stripColor(AppTokens.of(sheet), e.state)),
                title: Text(e.title, maxLines: 1, overflow: TextOverflow.ellipsis),
                subtitle: Text(e.detail),
                onTap: () {
                  Navigator.of(sheet).pop();
                  widget.onOpen(e);
                },
              ),
          ]),
        ),
      );

  @override
  Widget build(BuildContext context) {
    final entries = ref.watch(stripEntriesProvider(widget.creds));
    if (entries.isEmpty) return const SizedBox.shrink();
    final t = AppTokens.of(context);
    final s = Theme.of(context).colorScheme;
    final summary = stripSummary(entries);
    final band = widget.desktop ? _desktop(entries, t, s, summary) : _phone(entries, t, s, summary);
    return Material(
      color: s.surfaceContainerHigh,
      child: SafeArea(bottom: false, child: band),
    );
  }

  Widget _phone(List<StripEntry> entries, AppTokens t, ColorScheme s, String summary) {
    final first = entries.first;
    return Semantics(
      button: true,
      label: 'Agents: $summary',
      excludeSemantics: true,
      child: InkWell(
        onTap: () => _sheet(entries),
        child: SizedBox(
          height: StatusStrip.phoneHeight,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12),
            child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
              Row(children: [
                for (final (i, e) in entries.indexed) ...[
                  if (i > 0) const SizedBox(width: 3),
                  Expanded(child: _Segment(entry: e, height: 4)),
                ],
              ]),
              const SizedBox(height: 6),
              Row(children: [
                if (first.state == StripState.needsYou) ...[
                  _Dot(color: t.needsYou),
                  const SizedBox(width: 6),
                  Flexible(
                    child: Text('${first.title} needs you',
                        maxLines: 1, overflow: TextOverflow.ellipsis, style: t.label.copyWith(color: s.onSurface, fontWeight: FontWeight.w600)),
                  ),
                ],
                const Spacer(),
                Text(summary, style: t.label.copyWith(color: s.onSurfaceVariant)),
              ]),
            ]),
          ),
        ),
      ),
    );
  }

  Widget _desktop(List<StripEntry> entries, AppTokens t, ColorScheme s, String summary) => SizedBox(
        height: StatusStrip.desktopHeight,
        child: Row(children: [
          for (final e in entries)
            Expanded(
              child: Semantics(
                button: true,
                label: '${e.title}, ${e.detail}',
                excludeSemantics: true,
                child: InkWell(
                  key: ValueKey('strip-${e.targetKind}-${e.targetId}'),
                  onTap: () => widget.onOpen(e),
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(8, 3, 8, 3),
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Expanded(
                        child: Row(children: [
                          _Dot(color: stripColor(t, e.state)),
                          const SizedBox(width: 6),
                          Expanded(
                            child: Text(
                              e.total > 0 ? '${e.title}  ${e.done}/${e.total}' : '${e.title} · ${e.detail}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: t.label.copyWith(color: s.onSurface),
                            ),
                          ),
                        ]),
                      ),
                      _Segment(entry: e, height: 3),
                    ]),
                  ),
                ),
              ),
            ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12),
            child: Text(summary, style: t.label.copyWith(color: s.onSurfaceVariant)),
          ),
        ]),
      );
}

/// A segment's bar: the track in the state colour, filled by finished steps (a session
/// that needs you is filled).
class _Segment extends StatelessWidget {
  const _Segment({required this.entry, required this.height});
  final StripEntry entry;
  final double height;

  @override
  Widget build(BuildContext context) {
    final t = AppTokens.of(context);
    final c = stripColor(t, entry.state);
    final fill = entry.total > 0 ? entry.done / entry.total : 1.0;
    final r = BorderRadius.circular(t.radiusSm);
    return Container(
      height: height,
      decoration: BoxDecoration(color: c.withValues(alpha: .25), borderRadius: r),
      alignment: Alignment.centerLeft,
      child: FractionallySizedBox(
        widthFactor: fill,
        heightFactor: 1,
        child: DecoratedBox(decoration: BoxDecoration(color: c, borderRadius: r)),
      ),
    );
  }
}

class _Dot extends StatelessWidget {
  const _Dot({required this.color});
  final Color color;

  @override
  Widget build(BuildContext context) => Container(width: 6, height: 6, decoration: BoxDecoration(color: color, shape: BoxShape.circle));
}
