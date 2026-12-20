// Ticket review and batch close (proposal 85): the built chip on any open state, the built
// filter and badge, multi-select with the batch bar, the results sheet, and event labels.
// Fake APIs only; the daemon side is checked in its own tests.

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';
import 'package:vibemobile/features/tickets/data/ticket_api.dart';
import 'package:vibemobile/features/tickets/data/ticket_review_api.dart';
import 'package:vibemobile/features/tickets/domain/ticket.dart';
import 'package:vibemobile/features/tickets/presentation/ticket_detail_screen.dart';
import 'package:vibemobile/features/tickets/presentation/ticket_list_panel.dart';

import 'inbox_fakes.dart';

final _built = '2026-12-19T10:00:00Z';

Map<String, dynamic> _row(int id, String state, String title, {String? builtAt, int hoursAgo = 1}) => {
      'id': id,
      'number': id,
      'type': 'bug',
      'state': state,
      'title': title,
      'createdAt': '2026-12-01T10:00:00Z',
      'updatedAt': DateTime.now().subtract(Duration(hours: hoursAgo)).toUtc().toIso8601String(),
      'hasChannel': true,
      'builtAt': builtAt,
    };

class _Tickets extends Fake implements TicketApi {
  List<Map<String, dynamic>> rows = [];
  Map<String, dynamic>? detail;
  final calls = <String>[];

  @override
  Future<List<TicketRow>> list(String projectId, {bool includeRejected = false}) async {
    calls.add('list');
    return [for (final j in rows) ?TicketRow.tryParse(j)];
  }

  @override
  Future<TicketDetail?> get(int id, {int? before, int? limit}) async => TicketDetail.tryParse(detail);

  @override
  Future<String> setState(int id, String op) async {
    calls.add('state $id $op');
    return op;
  }
}

class _Review implements TicketReviewApi {
  final calls = <String>[];

  /// Ids that come back failed, with their error.
  Map<int, String> failures = {};

  @override
  Future<void> clearBuilt(int id) async => calls.add('clear $id');

  @override
  Future<List<TicketBatchResult>> batch(String projectId, String action, List<int> ids) async {
    calls.add('batch $projectId $action ${ids.join(',')}');
    return [
      for (final id in ids)
        failures.containsKey(id) ? TicketBatchResult(id: id, ok: false, error: failures[id]) : TicketBatchResult(id: id, ok: true, state: 'done_confirmed'),
    ];
  }
}

const _project = Project(id: 'p1', path: '/home/user/p1', name: 'P1');

void main() {
  group('models', () {
    test('row builtAt, detail builtNote, batch results, close op', () {
      final r = TicketRow.tryParse(_row(1, 'approved', 'x', builtAt: _built))!;
      expect(r.builtAt, DateTime.parse(_built));
      expect(r.awaitingReview, isTrue);
      expect(TicketRow.tryParse(_row(2, 'done_confirmed', 'x', builtAt: _built))!.awaitingReview, isFalse);
      expect(TicketRow.tryParse(_row(3, 'approved', 'x'))!.builtAt, isNull);
      final d = TicketDetail.tryParse({
        'ticket': {..._row(4, 'approved', 'x', builtAt: _built), 'projectId': 'p1', 'builtNote': 'PR merged\u202e ok '},
      })!;
      expect(d.built, isTrue);
      expect(d.builtNote, 'PR merged ok'); // invisible controls stripped
      expect(TicketBatchResult.tryParse({'id': 5, 'ok': false, 'error': 'not_built'})!.error, 'not_built');
      expect(TicketBatchResult.tryParse({'ok': true}), isNull);
      expect(ticketCloseBuiltOp('approved'), 'close_built');
      expect(ticketCloseBuiltOp('in_progress'), 'close_built');
      expect(ticketCloseBuiltOp('ready_for_review'), 'confirmed');
    });
  });

  group('detail', () {
    Map<String, dynamic> detail(String state, {String? note, List<Map<String, dynamic>> events = const []}) => {
          'ticket': {
            ..._row(7, state, 'Dark mode', builtAt: _built),
            'projectId': 'p1',
            'summary': 's',
            'text': 't',
            'links': {'related': null, 'regressionOf': null},
            'builtNote': note,
          },
          'events': events,
          'hasMore': false,
        };

    Future<(_Tickets, _Review)> open(WidgetTester tester, Map<String, dynamic> d) async {
      final api = _Tickets()..detail = d;
      final review = _Review();
      await tester.pumpWidget(MaterialApp(key: UniqueKey(), home: TicketDetailScreen(creds: testCreds, ticketId: 7, api: api, reviewApi: review, members: const {})));
      await tester.pumpAndSettle();
      return (api, review);
    }

    testWidgets('chip on approved: the note as plain text, Close sends close_built', (tester) async {
      const note = 'Merged in abc123. See [the PR](https://evil.example/x) **now**';
      final (api, _) = await open(tester, detail('approved', note: note));
      expect(find.text('Built — awaiting your review'), findsOneWidget);
      expect(find.text(note), findsOneWidget); // verbatim: no markdown, no link
      await tester.tap(find.widgetWithText(FilledButton, 'Close'));
      await tester.pumpAndSettle();
      expect(api.calls, ['state 7 close_built']);
    });

    testWidgets('in ready_for_review, Close confirms; Not done clears the flag', (tester) async {
      var (api, review) = await open(tester, detail('ready_for_review'));
      await tester.tap(find.widgetWithText(FilledButton, 'Close'));
      await tester.pumpAndSettle();
      expect(api.calls, ['state 7 confirmed']);
      (api, review) = await open(tester, detail('in_progress'));
      await tester.tap(find.widgetWithText(OutlinedButton, 'Not done'));
      await tester.pumpAndSettle();
      expect(review.calls, ['clear 7']);
      expect(api.calls, isEmpty);
    });

    testWidgets('event labels: closed it as built, marked it built, marked it not done', (tester) async {
      await open(tester, detail('done_confirmed', events: [
        {'id': 1, 'kind': 'built', 'author': 's_abc', 'text': 'tests green', 'files': [], 'createdAt': '2026-12-19T10:00:00Z'},
        {'id': 2, 'kind': 'built_cleared', 'author': 'owner-app', 'text': null, 'files': [], 'createdAt': '2026-12-19T11:00:00Z'},
        {'id': 3, 'kind': 'state', 'author': 'owner-app', 'text': 'close_built', 'files': [], 'createdAt': '2026-12-19T12:00:00Z'},
      ]));
      expect(find.text('Built — awaiting your review'), findsNothing); // closed: no chip
      expect(find.textContaining('s_abc marked it built'), findsOneWidget);
      expect(find.text('tests green'), findsOneWidget);
      expect(find.textContaining('You marked it not done'), findsOneWidget);
      expect(find.textContaining('You closed it as built'), findsOneWidget);
      expect(ticketStateEventText('close_built'), 'closed it as built');
      expect(ticketStateEventText('built'), 'marked it built');
      expect(ticketStateEventText('built_cleared'), 'marked it not done');
    });
  });

  group('list', () {
    List<Map<String, dynamic>> rows() => [
          _row(1, 'approved', 'One built', builtAt: _built, hoursAgo: 1),
          _row(2, 'in_progress', 'Two built', builtAt: _built, hoursAgo: 2),
          _row(3, 'approved', 'Three plain', hoursAgo: 3),
          _row(4, 'done_confirmed', 'Four closed', builtAt: _built, hoursAgo: 4),
        ];

    Future<(_Tickets, _Review)> open(WidgetTester tester) async {
      final api = _Tickets()..rows = rows();
      final review = _Review();
      await tester.pumpWidget(MaterialApp(home: Scaffold(body: TicketListPanel(creds: testCreds, project: _project, api: api, reviewApi: review))));
      await tester.pumpAndSettle();
      return (api, review);
    }

    testWidgets('filter count and badge: only open flagged tickets', (tester) async {
      await open(tester);
      expect(find.byIcon(Icons.build_circle_outlined), findsNWidgets(2)); // the row badge
      await tester.tap(find.text('Built — awaiting review (2)'));
      await tester.pumpAndSettle();
      expect(find.text('One built'), findsOneWidget);
      expect(find.text('Two built'), findsOneWidget);
      expect(find.text('Three plain'), findsNothing);
      expect(find.text('Recently done (1)'), findsNothing);
    });

    testWidgets('long-press selects; the bar counts, selects all, and sends for review', (tester) async {
      final (api, review) = await open(tester);
      await tester.longPress(find.text('Two built'));
      await tester.pumpAndSettle();
      expect(find.text('1 selected'), findsOneWidget);
      for (final b in ['Close as done', 'Send for review', 'Not done', 'Select all in this filter']) {
        expect(find.text(b), findsOneWidget, reason: b);
      }
      await tester.tap(find.text('One built')); // while selecting, a tap toggles
      await tester.pumpAndSettle();
      expect(find.text('2 selected'), findsOneWidget);
      await tester.tap(find.text('Select all in this filter'));
      await tester.pumpAndSettle();
      expect(find.text('4 selected'), findsOneWidget);
      await tester.tap(find.text('Send for review'));
      await tester.pumpAndSettle();
      expect(review.calls, ['batch p1 send_review 1,2,3,4']); // display order
      expect(find.text('4 tickets updated.'), findsOneWidget);
      expect(find.textContaining('selected'), findsNothing); // successes drop out
      expect(api.calls, ['list', 'list']); // refreshed
    });

    testWidgets('desktop: checkbox and shift-click range', (tester) async {
      final (_, review) = await open(tester);
      final boxes = find.byType(Checkbox);
      await tester.tap(boxes.at(0));
      await tester.pumpAndSettle();
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.tap(boxes.at(2));
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.pumpAndSettle();
      expect(find.text('3 selected'), findsOneWidget);
      await tester.tap(find.text('Not done'));
      await tester.pumpAndSettle();
      expect(review.calls, ['batch p1 not_done 1,2,3']); // no confirm for Not done
    });

    testWidgets('Close as done on 2 asks first; results sheet lists the one failure', (tester) async {
      final (_, review) = await open(tester);
      review.failures = {3: 'not_built'};
      await tester.longPress(find.text('One built'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Three plain'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Close as done'));
      await tester.pumpAndSettle();
      expect(find.text('Close 2 tickets as done?'), findsOneWidget);
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(review.calls, isEmpty);
      await tester.tap(find.text('Close as done'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(FilledButton, 'Close as done').last);
      await tester.pumpAndSettle();
      expect(review.calls, ['batch p1 close 1,3']);
      expect(find.text('1 done, 1 failed'), findsOneWidget);
      expect(find.text('#3'), findsWidgets);
      expect(find.text('Not marked built'), findsOneWidget);
      await tester.tapAt(const Offset(10, 10)); // dismiss the sheet
      await tester.pumpAndSettle();
      expect(find.text('1 selected'), findsOneWidget); // the failure stays selected
    });
  });
}
