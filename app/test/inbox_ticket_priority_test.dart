// Ticket priority and links (proposal 79 U1b, 76 T3): the owner sets none / urgent / high /
// normal from the ticket detail through POST /tickets/:id/priority; the daemon's links show.
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';
import 'package:vibemobile/features/tickets/data/ticket_api.dart';
import 'package:vibemobile/features/tickets/data/ticket_priority_api.dart';
import 'package:vibemobile/features/tickets/domain/ticket.dart';
import 'package:vibemobile/features/tickets/presentation/ticket_detail_screen.dart';

import 'inbox_fakes.dart';

class _Tickets implements TicketApi {
  String priority = 'none';
  int gets = 0;

  @override
  Future<TicketDetail?> get(int id, {int? before, int? limit}) async {
    gets++;
    return TicketDetail.tryParse({
      'ticket': {
        'id': id, 'number': 23, 'type': 'bug', 'state': 'in_progress', 'title': 'Login fails on iOS',
        'createdAt': '2026-12-01T10:00:00Z', 'updatedAt': '2026-12-01T10:00:00Z', 'priority': priority,
        'projectId': 'p1', 'summary': '', 'text': 'x', 'author': 'owner-app', 'taskId': 'k_1',
        'links': {
          'related': null, 'regressionOf': null,
          'sessions': [{'id': 's_1', 'title': 'Build\u202e it', 'status': 'live'}],
          'merges': [{'id': 'mq_1', 'state': 'merged', 'target': 'main', 'sha': 'abcdef1234', 'commits': ['c1', 'c2'], 'updatedAt': '2026-12-02T10:00:00Z'}],
          'task': {'id': 'k_1', 'state': 'running'},
        },
      },
      'events': [], 'hasMore': false, 'attachments': [],
    });
  }

  @override
  Future<List<TicketRow>> list(String projectId, {bool includeRejected = false}) async => const [];
  @override
  Future<Map<String, TicketCount>> counts() async => const {};
  @override
  Future<List<TicketRow>> search(String q, {String? project, int limit = 20}) async => const [];
  @override
  Future<Uint8List> attachment(int ticketId, String fileId) async => Uint8List(0);
  @override
  Future<String> setState(int id, String op) async => op;
  @override
  Future<Session> build(int id, {String? model}) async => throw UnimplementedError();
  @override
  Future<String> makeTask(int id, {required String title, required String body}) async => 'k';
  @override
  Future<void> reply(int id, String text) async {}
  @override
  Future<({int id, int number})> create(String projectId, {required String type, required String title, required String summary, required String text}) async =>
      (id: 1, number: 1);
}

class _Priority implements TicketPriorityApi {
  _Priority(this.tickets);
  final _Tickets tickets;
  final calls = <String>[];
  Object? error;

  @override
  Future<String> set(int id, String priority) async {
    calls.add('$id $priority');
    if (error != null) throw error!;
    tickets.priority = priority;
    return priority;
  }
}

void main() {
  Future<(_Tickets, _Priority)> pump(WidgetTester tester) async {
    final tickets = _Tickets();
    final priority = _Priority(tickets);
    await tester.pumpWidget(MaterialApp(
      home: TicketDetailScreen(creds: testCreds, ticketId: 41, api: tickets, priorityApi: priority, members: const {}),
    ));
    await tester.pumpAndSettle();
    return (tickets, priority);
  }

  testWidgets('priority set from the ticket detail calls the owner route and reloads', (tester) async {
    final (tickets, priority) = await pump(tester);
    expect(find.text('No priority'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('ticket-priority')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Urgent').last);
    await tester.pumpAndSettle();
    expect(priority.calls, ['41 urgent']);
    expect(tickets.gets, 2);
    expect(find.text('Urgent'), findsOneWidget);
  });

  testWidgets('a refused priority says so and keeps the value', (tester) async {
    final (_, priority) = await pump(tester);
    priority.error = Exception('forbidden');
    await tester.tap(find.byKey(const ValueKey('ticket-priority')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('High').last);
    await tester.pumpAndSettle();
    expect(find.text('Could not set the priority: forbidden'), findsOneWidget);
    expect(find.text('No priority'), findsOneWidget);
  });

  testWidgets('the daemon-filled links show as plain text', (tester) async {
    await pump(tester);
    expect(find.text('Links'), findsOneWidget);
    expect(find.text('Task · running'), findsOneWidget);
    expect(find.text('Session · Build it · live'), findsOneWidget); // bidi control stripped
    expect(find.text('Merge into main · merged · abcdef1 · 2 commits'), findsOneWidget);
  });

  test('TicketRow: priority parsed, anything unknown is none', () {
    Map<String, dynamic> row(Object? p) => {'id': 1, 'number': 1, 'priority': p};
    expect(TicketRow.tryParse(row('high'))!.priority, 'high');
    expect(TicketRow.tryParse(row('low'))!.priority, 'none');
    expect(TicketRow.tryParse(row(null))!.priority, 'none');
  });

  test('TicketPriorityApi posts to /tickets/:id/priority; an error code throws', () async {
    final seen = <String>[];
    var code = 200;
    final dio = Dio()
      ..interceptors.add(InterceptorsWrapper(onRequest: (o, h) {
        seen.add('${o.method} ${o.path} ${o.data}');
        h.resolve(Response(requestOptions: o, statusCode: code, data: code == 200 ? {'priority': 'high'} : {'error': 'forbidden'}));
      }));
    expect(await TicketPriorityApi(dio).set(7, 'high'), 'high');
    expect(seen, ['POST /tickets/7/priority {priority: high}']);
    code = 403;
    await expectLater(TicketPriorityApi(dio).set(7, 'urgent'), throwsA(predicate((e) => '$e'.contains('forbidden'))));
  });
}
