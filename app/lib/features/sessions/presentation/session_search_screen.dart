import 'dart:async';

import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../chat/presentation/chat_screen.dart';
import '../../terminal/presentation/terminal_screen.dart';
import '../../tickets/data/ticket_api.dart';
import '../../tickets/domain/ticket.dart';
import '../../tickets/presentation/ticket_detail_screen.dart';
import '../../tickets/presentation/ticket_list_panel.dart';
import '../data/session_api.dart';
import '../domain/session.dart';

/// Find any session across all projects by free text (project / title / kind /
/// status). Distinct from the live-only switcher: this includes dead/stale rows. Tickets
/// (proposal 75 G9) come from the daemon's search, debounced; sessions stay client-side.
class SessionSearchScreen extends StatefulWidget {
  const SessionSearchScreen({super.key, required this.creds, this.ticketApi});
  final Creds creds;

  /// Tests inject a fake; the app builds one from [creds].
  final TicketApi? ticketApi;

  @override
  State<SessionSearchScreen> createState() => _SessionSearchScreenState();
}

class _SessionSearchScreenState extends State<SessionSearchScreen> {
  late final SessionApi _api = SessionApi(dioFor(widget.creds));
  late final TicketApi _tickets = widget.ticketApi ?? TicketApi(dioFor(widget.creds));
  Timer? _debounce;
  List<TicketRow> _ticketHits = const [];
  int _ticketSeq = 0;
  late Future<(List<Session>, Map<String, String>)> _future = _load();
  String _query = '';

  Future<(List<Session>, Map<String, String>)> _load() async {
    final sessions = await _api.allSessions();
    final projects = await _api.projects();
    return (sessions, {for (final p in projects) p.id: p.label});
  }

  @override
  void dispose() {
    _debounce?.cancel();
    super.dispose();
  }

  void _onQuery(String v) {
    setState(() => _query = v);
    _debounce?.cancel();
    final q = v.trim();
    final seq = ++_ticketSeq;
    if (q.length < 2) {
      if (_ticketHits.isNotEmpty) setState(() => _ticketHits = const []);
      return;
    }
    _debounce = Timer(const Duration(milliseconds: 300), () async {
      List<TicketRow> rows;
      try {
        rows = await _tickets.search(q);
      } catch (_) {
        rows = const []; // the sessions section still works offline of the ticket route
      }
      if (mounted && seq == _ticketSeq) setState(() => _ticketHits = rows);
    });
  }

  Future<void> _openTicket(TicketRow t) =>
      Navigator.of(context).push(sharedAxisRoute(TicketDetailScreen(creds: widget.creds, ticketId: t.id)));

  Future<void> _open(Session s) async {
    final Widget screen = s.kind == 'claude'
        ? ChatScreen(creds: widget.creds, session: s)
        : TerminalScreen(creds: widget.creds, session: s);
    await Navigator.of(context).push(sharedAxisRoute(screen));
    if (mounted) setState(() => _future = _load());
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: TextField(
          autofocus: true,
          decoration: const InputDecoration(hintText: 'Search sessions and tickets', border: InputBorder.none),
          onChanged: _onQuery,
        ),
      ),
      body: FutureBuilder<(List<Session>, Map<String, String>)>(
        future: _future,
        builder: (context, snap) {
          if (snap.connectionState == ConnectionState.waiting) {
            return const SkeletonList();
          }
          if (snap.hasError) return ErrorBody(message: '${snap.error}');
          final (sessions, names) = snap.data!;
          final hits = sessions
              .where((s) => sessionMatches(s, names[s.projectId] ?? s.projectId, _query))
              .toList();
          if (hits.isEmpty && _ticketHits.isEmpty) {
            return const EmptyState(icon: Icons.search_off_outlined, title: 'No matching sessions or tickets');
          }
          final theme = Theme.of(context);
          Widget header(String t) => Padding(
                padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.md, Spacing.lg, Spacing.xs),
                child: Text(t, style: theme.textTheme.labelLarge),
              );
          return ListView(
            children: [
              if (hits.isNotEmpty && _ticketHits.isNotEmpty) header('Sessions'),
              for (final s in hits)
                ListTile(
                  enabled: s.canOpen,
                  leading: Icon(s.kind == 'claude' ? Icons.smart_toy_outlined : Icons.terminal),
                  title: Text(s.label),
                  subtitle: Text('${names[s.projectId] ?? s.projectId} · ${s.kind} · ${s.status}'),
                  onTap: s.canOpen ? () => _open(s) : null,
                ),
              if (_ticketHits.isNotEmpty) header('Tickets'),
              for (final t in _ticketHits)
                TicketTile(
                  ticket: t,
                  showState: true,
                  projectName: names[t.projectId] ?? t.projectId,
                  onTap: () => _openTicket(t),
                ),
            ],
          );
        },
      ),
    );
  }
}
