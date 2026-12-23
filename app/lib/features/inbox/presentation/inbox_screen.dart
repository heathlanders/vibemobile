import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/shown.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../chat/presentation/chat_screen.dart';
import '../../dashboard/presentation/desktop_shell.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';
import '../../terminal/presentation/terminal_screen.dart';
import 'inbox_nav.dart';
import 'inbox_view.dart';

/// Desktop Inbox page (the rail's former Live item): Needs you, then Running sessions.
/// A session opens as its workspace tab (a pushed route only when no shell is showing).
class InboxScreen extends StatefulWidget {
  const InboxScreen({super.key, required this.creds});
  final Creds creds;

  @override
  State<InboxScreen> createState() => _InboxScreenState();
}

class _InboxScreenState extends State<InboxScreen> with ShownAware {
  late final SessionApi _api = SessionApi(dioFor(widget.creds));
  List<Project> _projects = const [];
  List<Session> _sessions = const [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void onShown() => _load();

  /// Projects and sessions only name and open the rows; a failure leaves the lists as
  /// they were (the inbox itself shows its own offline hint).
  Future<void> _load() async {
    try {
      final projects = await _api.projects();
      final sessions = await _api.allSessions();
      if (!mounted) return;
      setState(() {
        _projects = projects;
        _sessions = sessions;
      });
    } catch (_) {}
  }

  Future<void> _openSession(Session s) async {
    if (DesktopNav.openSession?.call(s) ?? false) return; // the workspace tab, not a route
    final Widget screen = s.kind == 'claude'
        ? ChatScreen(creds: widget.creds, session: s)
        : TerminalScreen(creds: widget.creds, session: s);
    await Navigator.of(context).push(sharedAxisRoute(screen));
    if (mounted) _load();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Inbox')),
      body: InboxView(
        projects: _projects,
        sessions: _sessions,
        onRefresh: _load,
        onOpenSession: _openSession,
        onOpenItem: (item) => openInboxTarget(
          context,
          widget.creds,
          item,
          projects: _projects,
          sessions: _sessions,
          openSession: _openSession,
          openProject: (_) => DesktopNav.openProjects?.call(),
        ),
      ),
    );
  }
}
