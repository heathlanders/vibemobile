// Proposal 84 L6: accessibility pass. Reduce-motion gates, semantics on custom controls, 200% text,
// the three meetsGuideline checks on the main screens in both themes, and the Compare flip.
// Fake APIs only; nothing here ran on a device or emulator, and no screen reader was used.
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/providers.dart';
import 'package:vibemobile/core/session_attention.dart';
import 'package:vibemobile/core/spacing.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/theme_controller.dart';
import 'package:vibemobile/core/widgets.dart';
import 'package:vibemobile/features/chat/presentation/chat_controller_pool.dart';
import 'package:vibemobile/features/chat/presentation/chat_screen.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/inbox/presentation/inbox_row.dart';
import 'package:vibemobile/features/inbox/presentation/inbox_view.dart';
import 'package:vibemobile/features/phone/presentation/phone_shell.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';
import 'package:vibemobile/features/settings/presentation/settings_screen.dart';
import 'package:vibemobile/features/tickets/data/ticket_api.dart';
import 'package:vibemobile/features/tickets/data/ticket_review_api.dart';
import 'package:vibemobile/features/tickets/domain/ticket.dart';
import 'package:vibemobile/features/tickets/presentation/ticket_detail_screen.dart';
import 'package:vibemobile/features/tickets/presentation/ticket_list_panel.dart';
import 'package:vibemobile/features/workspace/presentation/workspace_screen.dart';
import 'package:vibemobile/main.dart';

import '../screenshots/fakes.dart';
import '../screenshots/harness.dart' show loadFonts;
import 'inbox_fakes.dart';

const _phone = Size(360, 800);
final _t0 = DateTime.now().subtract(const Duration(hours: 1));

/// The app shell the screens run in: the real themes, optional 200% text, optional Remove animations.
Widget _app(Widget home, {required Brightness brightness, double scale = 1, bool still = false, Key? key}) => MaterialApp(
      key: key,
      theme: AppTheme.light,
      darkTheme: AppTheme.dark,
      themeMode: brightness == Brightness.dark ? ThemeMode.dark : ThemeMode.light,
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(scale), disableAnimations: still),
        child: child!,
      ),
      home: home,
    );

void _size(WidgetTester tester, Size s) {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = s;
  addTearDown(tester.view.reset);
}

/// Fixed pumps: spinners and carets must not hang the run.
Future<void> _frames(WidgetTester tester) async {
  for (var i = 0; i < 4; i++) {
    await tester.pump(const Duration(milliseconds: 300));
  }
}

/// Real time for fakes and the test HTTP client, then frames.
Future<void> _load(WidgetTester tester) async {
  for (var round = 0; round < 3; round++) {
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pump(const Duration(milliseconds: 100));
  }
  await tester.pump(const Duration(milliseconds: 300));
}

// ---- the screens under test ----

typedef _Pump = Future<void> Function(WidgetTester tester, Brightness b, double scale);

Future<void> _inbox(WidgetTester tester, Brightness b, double scale) async {
  _size(tester, _phone);
  final api = FakeInboxApi()
    ..rows = [
      ibJson('i1', title: 'Release prep', context: 'Bash', targetId: 's1'),
      ibJson('i2', kind: 'merge_ready', targetKind: 'merge', targetId: 'm1', project: 'p2', count: 3),
      ibJson('i3', kind: 'done', title: 'Fix links', targetId: 's9', read: DateTime.utc(2026, 10, 10, 10)),
      ibJson('i4', kind: 'system_alert', targetKind: 'system', targetId: 'system', project: null),
    ];
  final container = ProviderContainer(overrides: inboxOverrides(api, FakeConnector()));
  addTearDown(container.dispose);
  await tester.pumpWidget(UncontrolledProviderScope(
    container: container,
    child: _app(
      Scaffold(
        body: InboxView(
          projects: inboxTestProjects,
          sessions: [fakeSession('s1', 'Login flow'), fakeSession('s7', 'Background job', projectId: 'p2')],
          onOpenItem: (_) {},
          onOpenSession: (_) {},
          onRefresh: () async {},
        ),
      ),
      brightness: b,
      scale: scale,
    ),
  ));
  container.read(inboxProvider.notifier).start(testCreds);
  await settleInbox(tester);
}

Future<void> _chat(WidgetTester tester, Brightness b, double scale) async {
  _size(tester, _phone);
  final c = fakeController('s1', overviewRows());
  c.applyFrame({
    't': 'permission_request',
    'toolUseID': 'u1',
    'toolName': 'Bash',
    'description': 'Run the test suite',
  });
  addTearDown(c.dispose);
  await tester.pumpWidget(ProviderScope(
    child: _app(
      ChatScreen(creds: creds, session: fakeSession('s1', 'Login flow'), controller: c),
      brightness: b,
      scale: scale,
    ),
  ));
  await _frames(tester);
}

final _phoneRoutes = <String, Object>{
  '/projects': [
    {'id': 'p1', 'path': '/workspace/demo-app', 'name': 'demo-app', 'last_active': '2026-10-10T09:00:00Z'},
    {'id': 'p2', 'path': '/workspace/docs-site', 'name': 'docs-site', 'last_active': '2026-10-09T09:00:00Z'},
  ],
  '/sessions': [
    {'id': 's1', 'project_id': 'p1', 'kind': 'claude', 'status': 'live', 'created_at': '2026-10-01T09:00:00Z', 'title': 'Login flow', 'claude_session_id': 'c-s1'},
    {'id': 's2', 'project_id': 'p1', 'kind': 'claude', 'status': 'idle', 'created_at': '2026-10-01T09:00:00Z', 'title': 'Old idea', 'claude_session_id': 'c-s2'},
  ],
  '/presets': {'presets': []},
};

/// The phone Workspace: the project panel (the shell opens on it).
Future<void> _workspacePhone(WidgetTester tester, Brightness b, double scale) async {
  _size(tester, _phone);
  HttpOverrides.global = FakeHttp(_phoneRoutes);
  addTearDown(() => HttpOverrides.global = null);
  final pool = FakePool({'s1': fakeController('s1', overviewRows())});
  addTearDown(() {
    for (final c in pool.controllers.values) {
      c.dispose();
    }
  });
  final container = ProviderContainer(overrides: [chatControllerPoolProvider.overrideWithValue(pool), ...inboxOverrides(FakeInboxApi(), FakeConnector())]);
  addTearDown(container.dispose);
  await tester.pumpWidget(UncontrolledProviderScope(container: container, child: _app(const PhoneShell(creds: creds), brightness: b, scale: scale)));
  await _load(tester);
}

/// The desktop Workspace, empty state (sidebar plus "No session open").
Future<void> _workspaceDesktop(WidgetTester tester, Brightness b, double scale) async {
  _size(tester, const Size(1280, 800));
  HttpOverrides.global = FakeHttp(_phoneRoutes);
  addTearDown(() => HttpOverrides.global = null);
  await tester.pumpWidget(ProviderScope(child: _app(const WorkspaceScreen(creds: creds), brightness: b, scale: scale)));
  await _load(tester);
}

class _Tickets extends Fake implements TicketApi {
  _Tickets(this.detail);
  final Map<String, dynamic>? detail;
  @override
  Future<List<TicketRow>> list(String projectId, {bool includeRejected = false}) async => [
        TicketRow(id: 1, number: 1, type: 'bug', state: 'approved', title: 'Login fails after a token refresh on a slow connection', createdAt: _t0, updatedAt: _t0, builtAt: _t0),
        TicketRow(id: 2, number: 2, type: 'feature', state: 'proposed', title: 'Dark mode', createdAt: _t0, updatedAt: _t0),
      ];
  @override
  Future<TicketDetail?> get(int id, {int? before, int? limit}) async => TicketDetail.tryParse(detail);
}

class _Review implements TicketReviewApi {
  @override
  Future<void> clearBuilt(int id) async {}
  @override
  Future<List<TicketBatchResult>> batch(String projectId, String action, List<int> ids) async => [];
}

const _project = Project(id: 'p1', path: '/srv/web-shop', name: 'web-shop');

Future<void> _ticketList(WidgetTester tester, Brightness b, double scale) async {
  _size(tester, _phone);
  await tester.pumpWidget(ProviderScope(
    child: _app(
      Scaffold(body: TicketListPanel(creds: creds, project: _project, api: _Tickets(null), reviewApi: _Review())),
      brightness: b,
      scale: scale,
    ),
  ));
  await _frames(tester);
}

Future<void> _ticketDetail(WidgetTester tester, Brightness b, double scale) async {
  _size(tester, _phone);
  final api = _Tickets({
    'ticket': {
      'id': 7,
      'number': 7,
      'type': 'bug',
      'state': 'approved',
      'title': 'Login fails after a token refresh on a slow connection',
      'createdAt': '2026-12-01T10:00:00Z',
      'updatedAt': DateTime.now().subtract(const Duration(hours: 1)).toUtc().toIso8601String(),
      'hasChannel': true,
      'builtAt': '2026-12-19T10:00:00Z',
      'priority': 'high',
      'mergedInto': 3,
      'projectId': 'p1',
      'summary': 'The refresh races the first request.',
      'text': 'Steps: log in, wait, tap Send.',
      'mergedIntoId': 3,
      'links': {'related': null, 'regressionOf': null},
    },
    'events': <Object>[],
    'hasMore': false,
  });
  await tester.pumpWidget(ProviderScope(
    child: _app(TicketDetailScreen(creds: creds, ticketId: 7, api: api, reviewApi: _Review(), members: const {}), brightness: b, scale: scale),
  ));
  await _frames(tester);
}

Future<void> _settings(WidgetTester tester, Brightness b, double scale) async {
  _size(tester, _phone);
  await tester.pumpWidget(ProviderScope(
    overrides: [labBuildProvider.overrideWithValue(true)],
    child: _app(const SettingsScreen(creds: creds), brightness: b, scale: scale),
  ));
  await _frames(tester);
}

/// Text that must be on screen after the pump, so a blank or error screen cannot pass.
const _markers = {
  'Inbox': 'Release prep',
  'chat': 'Allow Bash?',
  'Workspace (phone)': 'Login flow',
  'Workspace (desktop)': 'No session open',
  'ticket list': 'Dark mode',
  'ticket detail': 'Login fails after',
  'settings': 'CONNECTION',
};

final _screens = <String, _Pump>{
  'Inbox': _inbox,
  'chat': _chat,
  'Workspace (phone)': _workspacePhone,
  'Workspace (desktop)': _workspaceDesktop,
  'ticket list': _ticketList,
  'ticket detail': _ticketDetail,
  'settings': _settings,
};


// ---- text contrast: known false positives of the stock guideline ----
//
// The stock guideline compares the most frequent light pixel with the most frequent dark pixel in each
// text's box. It misreads two cases here (pixel counts in docs/style-lab/L6.md):
// - thin 12 px strokes rarely cover a whole pixel, so a half-covered edge pixel outnumbers the real
//   text colour;
// - the long code line's box runs past its horizontal scroll view, so both "modes" are backgrounds.
// These nodes are left out of the stock check and their real colours are asserted instead; every other
// node on the screen still goes through the stock guideline unchanged.

const _codeLine = 'export function verify(token: string): boolean {\n  return store.has(hash(token));\n}';
const _toolRun = '3 tool calls · Read ×2 · Grep';

/// screen -> brightness -> semantics labels the stock guideline mis-measures.
const _knownContrastArtifacts = <String, Map<Brightness, Set<String>>>{
  'chat': {
    Brightness.dark: {_codeLine},
    Brightness.light: {_codeLine, _toolRun},
  },
  'ticket detail': {
    Brightness.light: {'Nothing yet.'},
  },
  'settings': {
    Brightness.light: {'SERVER'},
  },
};

class _TextContrastWithout extends MinimumTextContrastGuideline {
  const _TextContrastWithout(this.labels);
  final Set<String> labels;

  @override
  bool shouldSkipNode(SemanticsData data) => super.shouldSkipNode(data) || labels.contains(data.label);
}

double _ratio(Color a, Color b) {
  final l1 = a.computeLuminance(), l2 = b.computeLuminance();
  return (math.max(l1, l2) + .05) / (math.min(l1, l2) + .05);
}

/// The real contrast of the text found by [text]: its effective colour over the nearest filled ancestor
/// (else the page background).
double _realContrast(WidgetTester tester, Finder text) {
  final el = text.evaluate().first;
  final w = el.widget as Text;
  final fg = DefaultTextStyle.of(el).style.merge(w.style).color!;
  var bg = Theme.of(el).scaffoldBackgroundColor;
  var found = false;
  el.visitAncestorElements((a) {
    final x = a.widget;
    final c = x is DecoratedBox && x.decoration is BoxDecoration ? (x.decoration as BoxDecoration).color : null;
    if (c != null) {
      bg = c;
      found = true;
    }
    return !found;
  });
  return _ratio(fg, bg);
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  setUpAll(loadFonts);

  // ---- 1. Remove animations ----

  group('reduce motion', () {
    Widget host(Widget child, {required bool still}) =>
        MaterialApp(builder: (c, w) => MediaQuery(data: MediaQuery.of(c).copyWith(disableAnimations: still), child: w!), home: Scaffold(body: child));

    testWidgets('SkeletonBox pulses normally and holds still under Remove animations', (tester) async {
      await tester.pumpWidget(host(const SkeletonBox(width: 40), still: false));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isTrue);
      await tester.pumpWidget(host(const SkeletonBox(width: 40), still: true));
      await tester.pump();
      expect(tester.hasRunningAnimations, isFalse);
      await tester.pumpAndSettle(); // would time out if it still pulsed
    });

    testWidgets('StreamingCursor blinks normally; under Remove animations it is a solid, still block', (tester) async {
      await tester.pumpWidget(host(const StreamingCursor(), still: false));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.hasRunningAnimations, isTrue);
      expect(find.byType(FadeTransition).evaluate().any((e) => (e.widget as FadeTransition).child is Text), isTrue);
      await tester.pumpWidget(host(const StreamingCursor(), still: true));
      await tester.pump();
      expect(tester.hasRunningAnimations, isFalse);
      expect(find.text('▍'), findsOneWidget);
      await tester.pumpAndSettle();
    });

    testWidgets('FadeSlideIn rises normally; under Remove animations the child is there at once, no Opacity or Transform', (tester) async {
      await tester.pumpWidget(host(const FadeSlideIn(child: Text('hi')), still: false));
      await tester.pump(const Duration(milliseconds: 20));
      expect(tester.widget<Opacity>(find.ancestor(of: find.text('hi'), matching: find.byType(Opacity))).opacity, lessThan(1));
      await tester.pumpAndSettle();
      await tester.pumpWidget(host(const KeyedSubtree(key: ValueKey('again'), child: FadeSlideIn(child: Text('hi'))), still: true));
      expect(find.descendant(of: find.byType(FadeSlideIn), matching: find.byType(Opacity)), findsNothing);
      expect(find.descendant(of: find.byType(FadeSlideIn), matching: find.byType(Transform)), findsNothing);
      expect(tester.hasRunningAnimations, isFalse);
    });

    Future<void> pushRoute(WidgetTester tester, {required bool still}) async {
      await tester.pumpWidget(host(const SizedBox(), still: still));
      final nav = tester.state<NavigatorState>(find.byType(Navigator));
      nav.push(sharedAxisRoute<void>(const Scaffold(body: Text('page'))));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 20));
    }

    testWidgets('sharedAxisRoute slides and fades normally', (tester) async {
      await pushRoute(tester, still: false);
      final page = find.text('page');
      expect(find.ancestor(of: page, matching: find.byType(SlideTransition)), findsWidgets);
      await tester.pumpAndSettle();
    });

    testWidgets('sharedAxisRoute under Remove animations: no slide, no fade on the page', (tester) async {
      await pushRoute(tester, still: true);
      final page = find.text('page');
      expect(page, findsOneWidget);
      expect(find.ancestor(of: page, matching: find.byType(SlideTransition)), findsNothing);
      expect(find.ancestor(of: page, matching: find.byType(FadeTransition)).evaluate().where((e) => (e.widget as FadeTransition).opacity.value < 1), isEmpty);
    });

    testWidgets('Motion.of is zero under Remove animations and the duration otherwise', (tester) async {
      late BuildContext ctx;
      Widget probe(bool still) => host(Builder(builder: (c) {
            ctx = c;
            return const SizedBox();
          }), still: still);
      await tester.pumpWidget(probe(false));
      expect(Motion.of(ctx, Motion.base), Motion.base);
      await tester.pumpWidget(probe(true));
      expect(Motion.of(ctx, Motion.base), Duration.zero);
    });

    // A guard, not a proof: every explicit duration in lib/ goes through Motion.of or is one of the
    // widgets that gate themselves (the three above, FlashingBadge, and the chat fade-in that returns early).
    test('no ungated animation duration in lib/', () {
      const selfGated = {
        'lib/core/widgets.dart',
        'lib/core/session_attention.dart',
        'lib/core/spacing.dart',
        'lib/features/chat/presentation/chat_screen.dart', // TweenAnimationBuilder after its disableAnimations early return
        'lib/features/dashboard/presentation/dashboard_screen.dart', // FadeSlideIn delay
        'lib/features/chat/domain/turn_status.dart',
        'lib/features/chat/domain/tool_groups.dart',
        'lib/core/reconnect.dart',
      };
      final animated = RegExp(r'duration:|animateTo|animateToPage|AnimationController');
      final offenders = <String>[];
      for (final f in Directory('lib').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.dart'))) {
        if (selfGated.contains(f.path)) continue;
        for (final (i, line) in f.readAsLinesSync().indexed) {
          if (animated.hasMatch(line) && !line.contains('Motion.of(')) offenders.add('${f.path}:${i + 1}: ${line.trim()}');
        }
      }
      // Network and timer durations are not animations; the phone shell's controller is only driven through
      // animateTo, which is gated (Motion.of).
      offenders.removeWhere((l) => RegExp(r'timeout|Timer|poll|Duration\((seconds|minutes|hours|days)|value: 1\)').hasMatch(l));
      expect(offenders, isEmpty);
    });
  });

  // ---- 2. Semantics ----

  group('semantics', () {
    testWidgets('Inbox row swipes have custom actions that act', (tester) async {
      final handle = tester.ensureSemantics();
      _size(tester, _phone);
      final api = FakeInboxApi()..rows = [ibJson('i1', title: 'Release prep', targetId: 's1')];
      final actions = FakeInboxActions();
      final container = ProviderContainer(overrides: inboxOverrides(api, FakeConnector(), actions: actions));
      addTearDown(container.dispose);
      await tester.pumpWidget(UncontrolledProviderScope(
        container: container,
        child: _app(
          Scaffold(body: InboxView(projects: inboxTestProjects, sessions: const [], onOpenItem: (_) {}, onOpenSession: (_) {}, onRefresh: () async {})),
          brightness: Brightness.dark,
        ),
      ));
      container.read(inboxProvider.notifier).start(testCreds);
      await settleInbox(tester);

      final data = tester.getSemantics(find.ancestor(of: find.byType(InboxRow), matching: find.byType(Semantics)).first).getSemanticsData();
      final labels = {for (final id in data.customSemanticsActionIds ?? <int>[]) CustomSemanticsAction.getAction(id)!.label: id};
      expect(labels.keys, containsAll(['Mark done', 'Snooze for an hour', 'Snooze until tomorrow']));

      final node = tester.getSemantics(find.ancestor(of: find.byType(InboxRow), matching: find.byType(Semantics)).first);
      tester.binding.renderViews.first.owner!.semanticsOwner!.performAction(node.id, SemanticsAction.customAction, labels['Mark done']);
      await settleInbox(tester);
      expect(api.calls.join(','), contains('done'));
      handle.dispose();
    });

    testWidgets('chat permission card: Allow and Deny are custom actions as well as swipes', (tester) async {
      final handle = tester.ensureSemantics();
      await _chat(tester, Brightness.dark, 1);
      final dismissible = find.byType(Dismissible);
      expect(dismissible, findsOneWidget);
      final owner = find.ancestor(of: dismissible, matching: find.byType(Semantics)).first;
      final ids = tester.getSemantics(owner).getSemanticsData().customSemanticsActionIds ?? <int>[];
      expect({for (final id in ids) CustomSemanticsAction.getAction(id)!.label}, containsAll(['Allow', 'Deny']));
      handle.dispose();
    });

    testWidgets('status dots that state something carry a label', (tester) async {
      final handle = tester.ensureSemantics();
      await tester.pumpWidget(_app(const Scaffold(body: Center(child: FlashingBadge(count: 2, showCount: false, child: Icon(Icons.inbox)))), brightness: Brightness.dark, still: true));
      expect(find.bySemanticsLabel('Needs you'), findsOneWidget);
      handle.dispose();
    });
  });

  // A mis-tap on Allow grants a permission, so the buttons keep out of the row's centre.
  group('Inbox row: the centre opens the peek, never Allow or Deny', () {
    for (final scale in [1.0, 2.0]) {
      testWidgets('phone width, ${(scale * 100).round()}% text', (tester) async {
        await _inbox(tester, Brightness.dark, scale);
        final row = find.byKey(const ValueKey('inbox-i1'));
        final centre = tester.getCenter(row);
        for (final label in ['Allow', 'Deny']) {
          final button = find.descendant(of: row, matching: find.ancestor(of: find.text(label), matching: find.bySubtype<ButtonStyleButton>()));
          final rect = tester.getRect(button);
          expect(rect.height, greaterThanOrEqualTo(48));
          expect(rect.width, greaterThanOrEqualTo(48));
          expect(rect.top, greaterThan(centre.dy), reason: '$label reaches the centre line');
        }
        await tester.tap(row);
        await tester.pumpAndSettle();
        expect(find.byKey(const ValueKey('peek-i1')), findsOneWidget);
      });
    }
  });

  // ---- 3 + 4. 200% text and the guidelines ----

  for (final entry in _screens.entries) {
    group(entry.key, () {
      testWidgets('200% text: no overflow or exception', (tester) async {
        await entry.value(tester, Brightness.dark, 2);
        expect(tester.takeException(), isNull);
        expect(find.textContaining(_markers[entry.key]!), findsWidgets);
        expect(MediaQuery.textScalerOf(tester.element(find.textContaining(_markers[entry.key]!).first)).scale(10), 20); // really 200%
        await tester.pumpWidget(const SizedBox()); // dispose before the test ends
        await tester.pump();
      });

      for (final b in Brightness.values) {
        for (final g in {'tap target (48 dp)': androidTapTargetGuideline, 'labeled tap target': labeledTapTargetGuideline}.entries) {
          testWidgets('${b.name} theme: ${g.key}', (tester) async {
            await entry.value(tester, b, 1);
            expect(tester.takeException(), isNull);
            expect(find.textContaining(_markers[entry.key]!), findsWidgets);
            await expectLater(tester, meetsGuideline(g.value));
            await tester.pumpWidget(const SizedBox());
            await tester.pump();
          });
        }
        testWidgets('${b.name} theme: text contrast (4.5:1)', (tester) async {
          await entry.value(tester, b, 1);
          expect(tester.takeException(), isNull);
          final known = _knownContrastArtifacts[entry.key]?[b] ?? const <String>{};
          await expectLater(tester, meetsGuideline(known.isEmpty ? textContrastGuideline : _TextContrastWithout(known)));
          for (final label in known) {
            final finder = label == _codeLine ? find.textContaining('export function') : find.text(label);
            expect(_realContrast(tester, finder), greaterThanOrEqualTo(4.5), reason: label);
          }
          await tester.pumpWidget(const SizedBox());
          await tester.pump();
        });
      }
    });
  }

  // ---- 5. Compare flip ----

  group('compare flip', () {
    Future<(ProviderContainer, NavigatorState)> start(WidgetTester tester) async {
      final container = ProviderContainer(overrides: [
        labBuildProvider.overrideWithValue(true),
        credsProvider.overrideWith((ref) async => null),
      ]);
      addTearDown(container.dispose);
      await tester.pumpWidget(UncontrolledProviderScope(container: container, child: const VibeMobileApp()));
      await tester.pumpAndSettle();
      final nav = tester.state<NavigatorState>(find.byType(Navigator));
      // A pushed page with the widgets whose text styles differ between the looks.
      nav.push(MaterialPageRoute<void>(
        builder: (_) => Scaffold(
          appBar: AppBar(title: const Text('pushed page')),
          bottomNavigationBar: NavigationBar(destinations: const [NavigationDestination(icon: Icon(Icons.inbox), label: 'Inbox'), NavigationDestination(icon: Icon(Icons.settings), label: 'Settings')]),
          body: ListView(children: [
            const ListTile(title: Text('row'), subtitle: Text('sub')),
            const Chip(label: Text('chip')),
            FilledButton(onPressed: () {}, child: const Text('go')),
            const TextField(decoration: InputDecoration(labelText: 'field')),
            SegmentedButton<int>(segments: const [ButtonSegment(value: 1, label: Text('a')), ButtonSegment(value: 2, label: Text('b'))], selected: const {1}, onSelectionChanged: (_) {}),
          ]),
        ),
      ));
      await tester.pumpAndSettle();
      return (container, nav);
    }

    for (final mode in ThemeMode.values.where((m) => m != ThemeMode.system)) {
      testWidgets('flipping Compare (${mode.name}) animates in place: nothing thrown, navigation kept', (tester) async {
        SharedPreferences.setMockInitialValues({'theme_mode': mode.name});
        final (container, nav) = await start(tester);
        await container.read(themeModeProvider.notifier).toggle();
        await container.read(themeModeProvider.notifier).toggle(); // back to the pref's own mode
        await tester.pumpAndSettle();
        final before = Theme.of(tester.element(find.text('pushed page'))).scaffoldBackgroundColor;

        for (final classic in [true, false]) {
          await container.read(classicThemeProvider.notifier).set(classic);
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 100)); // the lerp has started
          await tester.pump(const Duration(milliseconds: 50)); // and is under way
          expect(tester.takeException(), isNull);
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull);
          expect(find.text('pushed page'), findsOneWidget);
          expect(tester.state<NavigatorState>(find.byType(Navigator)), same(nav));
          final now = Theme.of(tester.element(find.text('pushed page'))).scaffoldBackgroundColor;
          expect(now == before, !classic); // classic differs from Quiet; flipping back restores Quiet
        }
      });
    }

    testWidgets('both looks use the same inherit value for every text style that is lerped', (tester) async {
      for (final b in Brightness.values) {
        final q = AppTheme.quiet(b), c = AppTheme.classic(b);
        ThemeData.lerp(c, q, .5);
        ThemeData.lerp(q, c, .5);
        final qt = q.extension<AppTokens>()!, ct = c.extension<AppTokens>()!;
        for (final (a, z) in [(qt.title, ct.title), (qt.heading, ct.heading), (qt.body, ct.body), (qt.label, ct.label), (qt.mono, ct.mono)]) {
          expect(a.inherit, z.inherit);
        }
      }
    });
  });
}
