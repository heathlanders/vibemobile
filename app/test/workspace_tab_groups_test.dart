import 'dart:convert';
import 'dart:io';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/session_attention.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/dashboard/presentation/desktop_shell.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';
import 'package:vibemobile/features/workspace/data/workspace_prefs.dart';
import 'package:vibemobile/features/workspace/presentation/workspace_screen.dart';

/// Proposal 86: the tab cap follows the server's live limits; tabs group by project.
void main() {
  late HttpServer server;

  // flutter_test answers every HTTP request with a 400; these tests talk to a real local server.
  setUp(() {
    HttpOverrides.global = null;
    SharedPreferences.setMockInitialValues({});
  });

  Map<String, Object?> sessionJson(String id, String project) => {
        'id': id,
        'project_id': project,
        'kind': 'terminal',
        'status': 'live',
        'created_at': '2026-12-17T00:00:00Z',
        'title': id,
      };

  Session session(String id, String project) => Session.fromJson(sessionJson(id, project));

  /// A tiny daemon: projects Alpha (pa) and Beta (pb), [ids] as live terminal sessions
  /// (the project is the id's first letter), and `/system` limits when [limits] is given (else 404).
  Future<Creds> startServer(WidgetTester t, {required List<String> ids, Map<String, int>? limits}) async {
    server = (await t.runAsync(() => HttpServer.bind('127.0.0.1', 0)))!;
    await t.runAsync(() async {
      server.listen((req) {
        final p = req.uri.path;
        req.response.headers.contentType = ContentType.json;
        if (p == '/projects') {
          req.response.write(jsonEncode([
            {'id': 'pa', 'path': '/src/alpha', 'name': 'Alpha'},
            {'id': 'pb', 'path': '/src/beta', 'name': 'Beta'},
          ]));
        } else if (p == '/sessions') {
          req.response.write(jsonEncode([for (final id in ids) sessionJson(id, 'p${id[0]}')]));
        } else if (p == '/presets') {
          req.response.write('[]');
        } else if (p == '/system' && limits != null) {
          req.response.write(jsonEncode({'limits': limits}));
        } else {
          req.response.statusCode = 404;
          req.response.write('{"error":"not found"}');
        }
        req.response.close();
      });
    });
    addTearDown(() => server.close(force: true));
    return Creds('http://127.0.0.1:${server.port}', 't');
  }

  Future<void> settle(WidgetTester t, [int rounds = 8]) async {
    for (var i = 0; i < rounds; i++) {
      await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 40)));
      await t.pump(const Duration(milliseconds: 100));
    }
  }

  Future<void> pumpWorkspace(WidgetTester t, Creds creds, {Size size = const Size(1280, 800)}) async {
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetDevicePixelRatio);
    t.view.physicalSize = size;
    addTearDown(t.view.resetPhysicalSize);
    await t.pumpWidget(ProviderScope(child: MaterialApp(theme: AppTheme.dark, home: WorkspaceScreen(creds: creds))));
    await settle(t);
  }

  Future<void> release(WidgetTester t) async {
    await t.pumpWidget(const SizedBox());
    await t.pump(const Duration(seconds: 5));
    await t.pump(const Duration(minutes: 1)); // a terminal tab's reconnect backoff
  }

  Future<void> open(WidgetTester t, String id) async {
    DesktopNav.openInWorkspace!(session(id, 'p${id[0]}'));
    await settle(t, 3);
  }

  /// Tab titles left to right.
  List<String> order(WidgetTester t) {
    final chips = find.byType(InputChip).evaluate().map((e) => e.widget as InputChip).toList();
    final titles = [for (final c in chips) ((c.label as SizedBox).child! as Row).children.first as Flexible];
    final pairs = [
      for (final (i, c) in find.byType(InputChip).evaluate().indexed)
        (t.getTopLeft(find.byWidget(c.widget)).dx, ((titles[i].child) as Text).data!),
    ]..sort((a, b) => a.$1.compareTo(b.$1));
    return [for (final p in pairs) p.$2];
  }

  Future<void> restoreWith(List<String> ids, {String? active, List<String>? collapsed}) async {
    SharedPreferences.setMockInitialValues({
      'workspace_tab_ids': ids,
      'workspace_active_id': ?active,
      'workspace_collapsed_groups': ?collapsed,
    });
  }

  Finder header(String name) => find.byTooltip(name);

  testWidgets('the tab cap is the server claude + terminal limit', (t) async {
    final creds = await startServer(t, ids: ['a1', 'a2', 'a3', 'a4'], limits: {'claude': 2, 'terminal': 1, 'worktrees': 12});
    await pumpWorkspace(t, creds);
    for (final id in ['a1', 'a2', 'a3', 'a4']) {
      await open(t, id);
    }
    expect(find.byType(InputChip), findsNWidgets(3));
    expect(find.text('Close a tab first (max 3).'), findsOneWidget);
    await release(t);
  });

  testWidgets('without limits from /system the cap falls back to 8', (t) async {
    final ids = [for (var i = 1; i <= 9; i++) 'a$i'];
    final creds = await startServer(t, ids: ids);
    await pumpWorkspace(t, creds);
    for (final id in ids) {
      await open(t, id);
    }
    expect(find.byType(InputChip), findsNWidgets(WorkspaceScreen.fallbackMaxTabs));
    expect(find.text('Close a tab first (max 8).'), findsOneWidget);
    await release(t);
  });

  testWidgets('a new tab lands at the end of its project group', (t) async {
    final creds = await startServer(t, ids: ['a1', 'b1', 'a2', 'b2']);
    await pumpWorkspace(t, creds);
    for (final id in ['a1', 'b1', 'a2', 'b2']) {
      await open(t, id);
    }
    expect(order(t), ['a1', 'a2', 'b1', 'b2']);
    expect(header('Alpha'), findsOneWidget);
    expect(header('Beta'), findsOneWidget);
    await release(t);
  });

  testWidgets('restored tabs are regrouped, keeping the order within each project', (t) async {
    await restoreWith(['b1', 'a1', 'b2', 'a2'], active: 'a1');
    final creds = await startServer(t, ids: ['a1', 'a2', 'b1', 'b2']);
    await pumpWorkspace(t, creds);
    expect(order(t), ['b1', 'b2', 'a1', 'a2']); // Beta opened first, so its group stays first
    final (ids, _) = await t.runAsync(WorkspacePrefs.load) as (List<String>, String?);
    expect(ids, ['b1', 'b2', 'a1', 'a2']);
    await release(t);
  });

  testWidgets('a header collapses and expands its group, and the choice persists', (t) async {
    await restoreWith(['a1', 'a2', 'b1', 'b2'], active: 'a1');
    final creds = await startServer(t, ids: ['a1', 'a2', 'b1', 'b2']);
    await pumpWorkspace(t, creds);
    final handle = t.ensureSemantics();
    await t.tap(header('Beta'));
    await settle(t, 2);
    expect(find.bySemanticsLabel('Beta group, 2 tabs, collapsed'), findsOneWidget);
    expect(order(t), ['a1', 'a2']);
    expect(find.byKey(const ValueKey('group-count-pb')), findsOneWidget);
    expect(t.widget<Text>(find.byKey(const ValueKey('group-count-pb'))).data, '2');
    expect(await t.runAsync(WorkspacePrefs.loadCollapsed), {'pb'});

    await t.tap(header('Beta'));
    await settle(t, 2);
    expect(order(t), ['a1', 'a2', 'b1', 'b2']);
    expect(find.byKey(const ValueKey('group-count-pb')), findsNothing);
    expect(find.bySemanticsLabel('Beta group, 2 tabs, expanded'), findsOneWidget);
    expect(await t.runAsync(WorkspacePrefs.loadCollapsed), isEmpty);
    handle.dispose();
    await release(t);
  });

  testWidgets('collapsed groups come back collapsed after a restart', (t) async {
    await restoreWith(['a1', 'b1'], active: 'a1', collapsed: ['pb']);
    final creds = await startServer(t, ids: ['a1', 'b1']);
    await pumpWorkspace(t, creds);
    expect(order(t), ['a1']);
    await release(t);
  });

  testWidgets('a collapsed group shows an attention dot when one of its tabs needs you', (t) async {
    await restoreWith(['a1', 'b1', 'b2'], active: 'a1', collapsed: ['pb']);
    final creds = await startServer(t, ids: ['a1', 'b1', 'b2']);
    await pumpWorkspace(t, creds);
    final dot = find.byKey(const ValueKey('group-attention-pb'));
    expect(dot, findsNothing);
    ProviderScope.containerOf(t.element(find.byType(WorkspaceScreen)))
        .read(sessionAttentionProvider.notifier)
        .raise('b2', Attention.needsInput);
    await settle(t, 2);
    expect(dot, findsOneWidget);
    await t.tap(header('Beta')); // expand: the dot moves to the tab's own badge
    await settle(t, 2);
    expect(dot, findsNothing);
    await release(t);
  });

  testWidgets("the active tab's group cannot stay collapsed", (t) async {
    await restoreWith(['a1', 'b1'], active: 'a1', collapsed: ['pb']);
    final creds = await startServer(t, ids: ['a1', 'b1']);
    await pumpWorkspace(t, creds);
    await t.tap(header('Alpha')); // the active group ignores a collapse
    await settle(t, 2);
    expect(order(t), ['a1']);
    expect(await t.runAsync(WorkspacePrefs.loadCollapsed), {'pb'});

    await open(t, 'b1'); // selecting a tab in a collapsed group expands it
    expect(order(t), ['a1', 'b1']);
    expect(await t.runAsync(WorkspacePrefs.loadCollapsed), isEmpty);
    await release(t);
  });

  testWidgets('a restored active tab in a stored-collapsed group opens expanded', (t) async {
    await restoreWith(['a1', 'b1'], active: 'b1', collapsed: ['pb']);
    final creds = await startServer(t, ids: ['a1', 'b1']);
    await pumpWorkspace(t, creds);
    expect(order(t), ['a1', 'b1']);
    await release(t);
  });

  testWidgets('Close group from the header menu detaches every tab of that project', (t) async {
    await restoreWith(['a1', 'a2', 'b1'], active: 'a1');
    final creds = await startServer(t, ids: ['a1', 'a2', 'b1']);
    await pumpWorkspace(t, creds);
    await t.tap(header('Alpha'), buttons: kSecondaryButton);
    await settle(t, 2);
    await t.tap(find.text('Close group'));
    await settle(t, 3);
    expect(order(t), ['b1']);
    final (ids, active) = await t.runAsync(WorkspacePrefs.load) as (List<String>, String?);
    expect(ids, ['b1']);
    expect(active, 'b1');
    await release(t);
  });

  testWidgets('dragging a header moves the whole group; dragging a tab reorders within its group', (t) async {
    await restoreWith(['a1', 'a2', 'b1', 'b2'], active: 'a1');
    final creds = await startServer(t, ids: ['a1', 'a2', 'b1', 'b2']);
    await pumpWorkspace(t, creds);

    await t.timedDragFrom(t.getCenter(header('Beta')), const Offset(-700, 0), const Duration(seconds: 1));
    await settle(t, 3);
    expect(order(t), ['b1', 'b2', 'a1', 'a2']);

    await t.timedDragFrom(t.getCenter(find.byTooltip('a2')), const Offset(-150, 0), const Duration(milliseconds: 600));
    await settle(t, 3);
    expect(order(t), ['b1', 'b2', 'a2', 'a1']); // stayed inside Alpha
    await release(t);
  });

  testWidgets('phone: headers are at least 48 dp and carry a group semantics label', (t) async {
    final handle = t.ensureSemantics();
    await restoreWith(['a1', 'b1'], active: 'a1', collapsed: ['pb']);
    final creds = await startServer(t, ids: ['a1', 'b1']);
    await pumpWorkspace(t, creds, size: const Size(412, 870));
    expect(t.getSize(find.descendant(of: header('Alpha'), matching: find.byType(InkWell))).height, greaterThanOrEqualTo(48));
    expect(t.getSize(find.descendant(of: header('Alpha'), matching: find.byType(InkWell))).width, greaterThanOrEqualTo(48));
    expect(find.bySemanticsLabel('Alpha group, 1 tab, expanded'), findsOneWidget);
    handle.dispose();
    await release(t);
  });
}
