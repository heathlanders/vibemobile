import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';
import 'package:vibemobile/features/tasks/data/task_api.dart';
import 'package:vibemobile/features/tasks/domain/task.dart';
import 'package:vibemobile/features/tasks/presentation/tasks_panel.dart';

// Server-side state lives in [tasks]; [gate] holds a write until the test completes it;
// [refuse] makes writes fail like TaskApi._check does on a 409.
class _FakeApi extends TaskApi {
  _FakeApi(this.tasks) : super(Dio());
  List<Task> tasks;
  Completer<void>? gate;
  String? refuse;
  int lists = 0;

  @override
  Future<List<Task>> list(String projectId) async {
    lists++;
    return tasks;
  }

  Future<void> _write(void Function() apply) async {
    await gate?.future;
    if (refuse != null) throw Exception(refuse);
    apply();
  }

  @override
  Future<Task> update(String id, {String? title, String? body, List<String>? scope, List<String>? deps, String? state}) async {
    await _write(() => tasks = [
          for (final t in tasks) t.id == id ? Task(id: t.id, projectId: t.projectId, title: t.title, state: state ?? t.state) : t,
        ]);
    return tasks.firstWhere((t) => t.id == id);
  }

  @override
  Future<void> delete(String id) => _write(() => tasks = tasks.where((t) => t.id != id).toList());
}

Future<void> _pump(WidgetTester tester, _FakeApi api) async {
  await tester.pumpWidget(MaterialApp(
    home: Scaffold(
      body: TasksPanel(
        creds: const Creds('http://localhost', 'tok'),
        project: const Project(id: 'p1', path: '/x/p', name: 'proj'),
        api: api,
      ),
    ),
  ));
  await tester.pumpAndSettle();
}

Future<void> _menu(WidgetTester tester, String action) async {
  await tester.tap(find.byType(PopupMenuButton<String>).first);
  await tester.pumpAndSettle();
  await tester.tap(find.text(action));
}

void main() {
  const review = Task(id: 't1', projectId: 'p1', title: 'Step a', state: 'review', sessionId: 's_1');

  testWidgets('Mark done moves the row at once and the list re-reads without reopening', (tester) async {
    final api = _FakeApi([review])..gate = Completer<void>();
    await _pump(tester, api);
    expect(find.text('Review · 1'), findsOneWidget);
    final listsBefore = api.lists;

    await _menu(tester, 'Mark done');
    await tester.pump();
    expect(find.text('Done · 1'), findsOneWidget, reason: 'optimistic, before the daemon answers');
    expect(find.text('Review · 1'), findsNothing);

    api.gate!.complete();
    await tester.pumpAndSettle();
    expect(find.text('Done · 1'), findsOneWidget);
    expect(api.lists, greaterThan(listsBefore), reason: 'refreshed from the daemon');
  });

  testWidgets('a 409 shows the daemon message plainly and the row is unchanged', (tester) async {
    final api = _FakeApi([review])..refuse = 'This step is still running: its task belongs to a running run';
    await _pump(tester, api);

    await _menu(tester, 'Mark done');
    await tester.pumpAndSettle();
    expect(find.text('Could not update: This step is still running: its task belongs to a running run'), findsOneWidget);
    expect(find.textContaining('Exception'), findsNothing);
    expect(find.text('Review · 1'), findsOneWidget);
    expect(find.text('Done · 1'), findsNothing);
  });

  testWidgets('Delete removes the row; a refused delete puts it back', (tester) async {
    final api = _FakeApi([review, const Task(id: 't2', projectId: 'p1', title: 'Other')]);
    await _pump(tester, api);

    api.refuse = 'Steps of the running run still depend on this one: its task belongs to a running run';
    await _menu(tester, 'Delete');
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, 'Delete'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Could not delete: Steps of the running run'), findsOneWidget);
    expect(find.text('Other'), findsOneWidget);
    expect(find.text('Ready · 1'), findsOneWidget);

    api.refuse = null;
    await _menu(tester, 'Delete');
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, 'Delete'));
    await tester.pumpAndSettle();
    expect(find.text('Other'), findsNothing);
    expect(find.text('Ready · 1'), findsNothing);
    expect(find.text('Review · 1'), findsOneWidget);
  });
}
