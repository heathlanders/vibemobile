// Proposal 84 L5: the status strip (L5a) and the run Live Update notifications it
// drives (L5b), on fake runs, a fake Inbox and a fake notification bridge.
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/status_strip.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/inbox/data/inbox_actions.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/inbox/domain/inbox_item.dart';
import 'package:vibemobile/features/notifications/data/live_updates.dart';
import 'package:vibemobile/features/runs/domain/run.dart';

import 'inbox_fakes.dart' show ibJson;

const _creds = Creds('https://box.example', 't');

RunSummary _run(String id, String title, {String orchestrator = '', Map<String, int> steps = const {}}) =>
    RunSummary(id: id, projectId: 'p1', title: title, state: 'running', orchestratorSessionId: orchestrator, stepCounts: steps);

InboxItem _row(String id, String targetKind, String targetId, String title) =>
    InboxItem.tryParse(ibJson(id, targetKind: targetKind, targetId: targetId, title: title))!;

class _FakeInbox extends InboxNotifier {
  _FakeInbox(this.items);
  final List<InboxItem> items;

  @override
  InboxState build() => InboxState(items: items, loaded: true);
}

class _FakeBridge implements LiveUpdateBridge {
  final shown = <LiveRun>[];
  final cleared = <String>[];

  @override
  Future<void> show(LiveRun run) async => shown.add(run);

  @override
  Future<void> clear(String runId) async => cleared.add(runId);
}

void main() {
  late List<RunSummary> runs;
  late List<InboxItem> inbox;
  late _FakeBridge bridge;
  late List<StripEntry> opened;

  setUp(() {
    runs = [];
    inbox = [];
    bridge = _FakeBridge();
    opened = [];
  });

  Future<void> pump(WidgetTester tester, {required bool desktop, bool enabled = true, bool still = false}) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = desktop ? const Size(1440, 900) : const Size(412, 915);
    addTearDown(tester.view.reset);
    await tester.pumpWidget(ProviderScope(
      overrides: [
        stripEnabledProvider.overrideWithValue(enabled),
        inboxRunningRunsProvider.overrideWithValue((_) async => runs),
        inboxProvider.overrideWith(() => _FakeInbox(inbox)),
        liveUpdateBridgeProvider.overrideWithValue(bridge),
      ],
      child: MaterialApp(
        builder: (context, child) => MediaQuery(data: MediaQuery.of(context).copyWith(disableAnimations: still), child: child!),
        home: Scaffold(
          body: StatusStripHost(
            creds: _creds,
            desktop: desktop,
            onOpen: opened.add,
            child: const Center(child: Text('content')),
          ),
        ),
      ),
    ));
    await tester.pump(); // first poll
    await tester.pump();
  }

  void needsAndRunning() {
    runs = [
      _run('r1', 'Add token refresh', steps: {'total': 5, 'completed': 2, 'running': 1, 'waiting': 2}),
      _run('r2', 'Slow requests', orchestrator: 's9', steps: {'total': 4, 'completed': 1, 'failed': 1, 'running': 2}),
    ];
    inbox = [_row('i1', 'session', 's9', 'Orchestrator'), _row('i2', 'session', 's5', 'Fix broken links')];
  }

  test('entries: runs with their finished steps, needs-you first, orchestrators not doubled', () {
    needsAndRunning();
    final e = stripEntries(runs, inbox);
    expect([for (final x in e) '${x.targetKind}:${x.targetId}:${x.state.name}'], [
      'run:r2:needsYou',
      'session:s5:needsYou',
      'run:r1:running',
    ]);
    expect((e[2].done, e[2].total, e[2].detail), (2, 5, 'Step 3 of 5'));
    expect((e[0].done, e[0].total), (2, 4));
    expect(stripSummary(e), '1 running · 2 need you');
  });

  testWidgets('hidden with nothing running', (tester) async {
    await pump(tester, desktop: false);
    expect(find.textContaining('running ·'), findsNothing);
    expect(tester.getSize(find.byType(StatusStrip)).height, 0);
    expect(tester.getTopLeft(find.text('content')).dy, greaterThan(400)); // child fills the space
  });

  testWidgets('hidden outside the lab look, even with runs', (tester) async {
    needsAndRunning();
    await pump(tester, desktop: false, enabled: false);
    expect(find.byType(StatusStrip), findsNothing);
    expect(bridge.shown, isEmpty);
  });

  testWidgets('phone: segments + summary, one 48 dp target opening a sheet', (tester) async {
    needsAndRunning();
    await pump(tester, desktop: false);
    expect(find.text('1 running · 2 need you'), findsOneWidget);
    expect(find.text('Slow requests needs you'), findsOneWidget);
    final target = find.descendant(of: find.byType(StatusStrip), matching: find.byType(InkWell));
    expect(target, findsOneWidget);
    expect(tester.getSize(target).height, greaterThanOrEqualTo(48));
    await expectLater(tester, meetsGuideline(androidTapTargetGuideline));

    await tester.tap(target);
    await tester.pumpAndSettle();
    expect(find.text('Fix broken links'), findsOneWidget);
    expect(find.text('Step 3 of 5'), findsOneWidget);
    await tester.tap(find.text('Add token refresh'));
    await tester.pumpAndSettle();
    expect(opened.single.targetId, 'r1');
  });

  testWidgets('desktop: named segments, each opens its target', (tester) async {
    needsAndRunning();
    await pump(tester, desktop: true);
    expect(find.text('1 running · 2 need you'), findsOneWidget);
    expect(find.text('Add token refresh  2/5'), findsOneWidget);
    expect(find.text('Fix broken links · Needs you'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('strip-session-s5')));
    await tester.pump();
    expect(opened.single.item?.targetId, 's5');
  });

  testWidgets('no animation under disableAnimations', (tester) async {
    // ProviderScope keeps one frame callback of its own, so compare against the strip
    // switched off rather than expecting zero.
    needsAndRunning();
    await pump(tester, desktop: false, still: true, enabled: false);
    final baseline = tester.binding.transientCallbackCount;
    for (final desktop in [false, true]) {
      await pump(tester, desktop: desktop, still: true);
      expect(find.byType(StatusStrip), findsOneWidget);
      await tester.pump(const Duration(milliseconds: 500));
      expect(tester.binding.transientCallbackCount, baseline);
      expect(
        find.descendant(
          // The band under its Material (whose own implicit wrappers never run here).
          of: find.descendant(of: find.byType(StatusStrip), matching: find.byType(SafeArea)),
          matching: find.byWidgetPredicate((w) => w is ImplicitlyAnimatedWidget || w is AnimatedWidget || w is ProgressIndicator),
        ),
        findsNothing,
      );
    }
  });

  testWidgets('Live Updates: one per run with its steps, cleared when the run ends', (tester) async {
    needsAndRunning();
    await pump(tester, desktop: false);
    expect({for (final r in bridge.shown) r.id}, {'r1', 'r2'});
    final r1 = bridge.shown.lastWhere((r) => r.id == 'r1');
    expect((r1.title, r1.text, r1.done, r1.total), ('Add token refresh', 'Step 3 of 5', 2, 5));
    expect(bridge.shown.lastWhere((r) => r.id == 'r2').text, 'Needs you');
    expect(bridge.cleared, isEmpty);

    runs = [runs.first];
    await tester.pump(stripPollEvery);
    await tester.pump();
    expect(bridge.cleared, ['r2']);

    await tester.pumpWidget(const SizedBox()); // shell gone: nothing left behind
    expect(bridge.cleared, ['r2', 'r1']);
  });
}
