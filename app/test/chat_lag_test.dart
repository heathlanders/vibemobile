import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/chat/data/transcript_cache.dart';
import 'package:vibemobile/features/chat/domain/chat_message.dart';
import 'package:vibemobile/features/chat/presentation/chat_screen.dart';
import 'package:vibemobile/features/chat/presentation/chat_session_controller.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';

class _CountingCache extends TranscriptCache {
  _CountingCache();
  final saves = <int>[];
  @override
  Future<List<ChatMessage>> load(String sessionId) async => [];
  @override
  Future<void> save(String sessionId, List<ChatMessage> messages) async => saves.add(messages.length);
}

/// Chat lag: opening a long chat, hidden tabs and cache writes must not block the UI thread.
void main() {
  const session = Session(id: 's1', projectId: 'p1', kind: 'claude', status: 'live', createdAt: '2026-01-01T00:00:00Z');
  Map<String, dynamic> history(int n) => {
        't': 'history',
        'messages': [
          for (var i = 0; i < n; i++) {'id': 'm$i', 'role': i.isEven ? 'user' : 'assistant', 'content': 'message $i\n\nsecond line'},
        ],
      };

  Future<(ChatSessionController, StateSetter, void Function(bool))> pump(WidgetTester t) async {
    SharedPreferences.setMockInitialValues({});
    final c = ChatSessionController(url: Uri.parse('ws://x/session/s1'), token: 't');
    addTearDown(c.dispose);
    var shown = true;
    late StateSetter set;
    final page = ChatScreen(creds: const Creds('http://127.0.0.1:1', 't'), session: session, controller: c);
    await t.pumpWidget(ProviderScope(
      child: MaterialApp(
        theme: AppTheme.dark,
        home: StatefulBuilder(builder: (_, ss) {
          set = ss;
          return Visibility(visible: shown, maintainState: true, child: page);
        }),
      ),
    ));
    await t.pump(const Duration(milliseconds: 100));
    return (c, set, (bool v) => set(() => shown = v));
  }

  Finder msg(int i) => find.textContaining('message $i\n', findRichText: true, skipOffstage: false);
  Finder reply(int i) => find.textContaining('message $i', findRichText: true, skipOffstage: false);
  ScrollPosition pos(WidgetTester t) => t.state<ScrollableState>(find.descendant(of: find.byType(CustomScrollView), matching: find.byType(Scrollable)).first).position;

  testWidgets('a long chat opens at the newest message', (t) async {
    final (c, _, _) = await pump(t);
    c.applyFrame(history(600));
    await t.pump();
    await t.pump();
    expect(reply(599).hitTestable(), findsOneWidget);
    expect(msg(0), findsNothing);
    expect(pos(t).pixels, pos(t).maxScrollExtent);
  });

  testWidgets('new messages follow at the bottom and do not move a scrolled-up view', (t) async {
    final (c, _, _) = await pump(t);
    c.applyFrame(history(100));
    await t.pump();
    c.applyFrame({'t': 'assistant', 'text': 'fresh one'});
    await t.pump();
    await t.pump(const Duration(seconds: 1));
    expect(find.textContaining('fresh one', findRichText: true).hitTestable(), findsOneWidget);

    pos(t).jumpTo(pos(t).maxScrollExtent - 1500);
    await t.pump(const Duration(seconds: 1));
    final seen = find.textContaining('second line', findRichText: true).hitTestable().first;
    final widget = t.widget(seen);
    final y = t.getTopLeft(seen).dy;
    c.applyFrame({'t': 'assistant', 'text': 'another\n\n' * 20});
    await t.pump();
    await t.pump(const Duration(seconds: 1));
    expect(t.getTopLeft(find.byWidget(widget)).dy, y);
  });

  testWidgets('a replaced transcript (reconnect) is shown from its newest message', (t) async {
    final (c, _, _) = await pump(t);
    c.applyFrame(history(50));
    await t.pump();
    for (var i = 0; i < 30; i++) {
      c.applyFrame({'t': 'assistant', 'text': 'live $i\n\nmore'});
    }
    await t.pump(const Duration(seconds: 1));
    c.applyFrame(history(82));
    await t.pump();
    await t.pump();
    expect(reply(81).hitTestable(), findsOneWidget);
  });

  testWidgets('a hidden tab does not rebuild, and catches up when shown', (t) async {
    final (c, _, show) = await pump(t);
    c.applyFrame(history(50));
    await t.pump();
    show(false);
    await t.pump();
    c.applyFrame({'t': 'assistant', 'text': 'while hidden'});
    await t.pump();
    final fresh = find.textContaining('while hidden', findRichText: true, skipOffstage: false);
    expect(fresh, findsNothing);
    show(true);
    await t.pump();
    await t.pump(const Duration(seconds: 1));
    expect(fresh.hitTestable(), findsOneWidget);
  });

  testWidgets('a burst of tool calls writes the transcript cache once; leaving flushes it', (t) async {
    final cache = _CountingCache();
    final c = ChatSessionController(url: Uri.parse('ws://x/session/s1'), token: 't', cache: cache, sessionId: 's1');
    for (var i = 0; i < 20; i++) {
      c.applyFrame({'t': 'tool_use', 'name': 'Bash', 'id': '$i', 'input': const {}});
    }
    expect(cache.saves, isEmpty);
    await t.pump(const Duration(seconds: 2));
    expect(cache.saves, [20]);
    c.applyFrame({'t': 'assistant', 'text': 'x'});
    c.dispose();
    expect(cache.saves, [20, 21]);
  });
}
