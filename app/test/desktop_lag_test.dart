import 'dart:convert';
import 'dart:io';
import 'dart:ui' show FrameTiming;

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/perf_log.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/dashboard/presentation/desktop_shell.dart';
import 'package:vibemobile/features/prompts/presentation/prompt_list_screen.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';

/// Desktop lag: a click must rebuild only what it changes, and a revisited page is not reloaded from blank.
void main() {
  Map<String, Object?> sessionJson(int i) =>
      {'id': 's$i', 'project_id': 'p0', 'kind': 'terminal', 'status': 'live', 'created_at': '2026-12-17T00:00:00Z', 'title': 'session $i'};
  final hits = <String>[];

  Future<void> settle(WidgetTester t, [int n = 5]) async {
    for (var i = 0; i < n; i++) {
      await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 30)));
      await t.pump(const Duration(milliseconds: 100));
    }
  }

  Future<void> pumpShell(WidgetTester t) async {
    HttpOverrides.global = null;
    SharedPreferences.setMockInitialValues({});
    hits.clear();
    final server = (await t.runAsync(() => HttpServer.bind('127.0.0.1', 0)))!;
    addTearDown(() => server.close(force: true));
    await t.runAsync(() async {
      server.listen((r) {
        final p = r.uri.path;
        hits.add(p);
        r.response.headers.contentType = ContentType.json;
        if (p == '/projects') {
          r.response.write(jsonEncode([for (var i = 0; i < 8; i++) {'id': 'p$i', 'path': '/src/p$i', 'name': 'Project $i'}]));
        } else if (p.endsWith('/sessions')) {
          r.response.write(jsonEncode([for (var i = 0; i < 3; i++) sessionJson(i)]));
        } else if (p == '/presets' || p == '/prompts') {
          r.response.write('[]');
        } else {
          r.response.statusCode = 404;
          r.response.write('{}');
        }
        r.response.close();
      });
    });
    t.view.devicePixelRatio = 1;
    t.view.physicalSize = const Size(1600, 900);
    addTearDown(t.view.reset);
    await t.pumpWidget(ProviderScope(
      child: MaterialApp(theme: AppTheme.dark, home: DesktopShell(creds: Creds('http://127.0.0.1:${server.port}', 't'))),
    ));
    await settle(t);
  }

  Future<void> release(WidgetTester t) async {
    await t.pumpWidget(const SizedBox());
    await t.pump(const Duration(minutes: 2));
  }

  testWidgets('switching tabs does not rebuild the project sidebar', (t) async {
    await pumpShell(t);
    for (var i = 0; i < 2; i++) {
      DesktopNav.openInWorkspace!(Session.fromJson(sessionJson(i)));
      await settle(t, 3);
    }
    var tiles = 0;
    debugOnRebuildDirtyWidget = (e, _) {
      if (e.widget is ExpansionTile) tiles++;
    };
    DesktopNav.openInWorkspace!(Session.fromJson(sessionJson(0)));
    await t.pump();
    debugOnRebuildDirtyWidget = null;
    expect(tiles, 0);
    await release(t);
  });

  testWidgets('sidebar menus hold no items until opened, and open on right-click', (t) async {
    await pumpShell(t);
    int items() => find.byType(MenuAnchor).evaluate().fold(0, (n, e) => n + (e.widget as MenuAnchor).menuChildren.length);
    expect(items(), 0);
    await t.tap(find.text('Project 1'), buttons: kSecondaryButton);
    await t.pump();
    await t.pump(const Duration(milliseconds: 300));
    expect(find.text('Overview').hitTestable(), findsOneWidget);
    await release(t);
  });

  testWidgets('a revisited rail page keeps its state and refreshes', (t) async {
    await pumpShell(t);
    void go(int i) => t.widget<NavigationRail>(find.byType(NavigationRail)).onDestinationSelected!(i);
    go(3);
    await settle(t);
    final state = t.state(find.byType(PromptListScreen));
    go(0);
    await settle(t);
    final before = hits.where((h) => h == '/prompts').length;
    go(3);
    await settle(t);
    expect(t.state(find.byType(PromptListScreen)), same(state));
    expect(hits.where((h) => h == '/prompts').length, before + 1);
    await release(t);
  });

  test('PerfLog sums up frames and resets', () {
    FrameTiming frame(int build, int raster) => FrameTiming(
          vsyncStart: 0,
          buildStart: 0,
          buildFinish: build * 1000,
          rasterStart: build * 1000,
          rasterFinish: (build + raster) * 1000,
          rasterFinishWallTime: (build + raster) * 1000,
        );
    final log = PerfLog();
    expect(log.flush(), isNull);
    log.add([frame(2, 3), frame(2, 3), frame(40, 10)]);
    expect(log.flush(), 'perf p50/p95/max ms: build 2.0/40.0/40.0 raster 3.0/10.0/10.0 total 5.0/50.0/50.0 frames 3 slow 1 mouse/s 0');
    expect(log.flush(), isNull);
  });
}
