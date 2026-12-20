import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/theme.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../chat/presentation/chat_screen.dart';
import '../../dashboard/presentation/desktop_shell.dart';
import '../../sessions/data/session_api.dart';
import '../../terminal/presentation/terminal_screen.dart';

/// A small coloured pill with a step's or run's state word. Unknown words get the neutral look.
class StateChip extends StatelessWidget {
  const StateChip(this.state, {super.key});
  final String state;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final tokens = AppTokens.of(context);
    // Status roles: the role colour on a faint wash of itself.
    final (bg, fg) = switch (state) {
      'running' || 'verifying' => (tokens.running.withValues(alpha: .15), tokens.running),
      'completed' || 'done' => (tokens.done.withValues(alpha: .15), tokens.done),
      'failed' || 'incomplete' => (tokens.failed.withValues(alpha: .15), tokens.failed),
      _ => (scheme.surfaceContainerHighest, scheme.onSurfaceVariant),
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: Spacing.sm, vertical: 2),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(tokens.radiusSm)),
      child: Text(state, style: Theme.of(context).textTheme.labelSmall?.copyWith(color: fg)),
    );
  }
}

/// Opens a step's worker session: the workspace tab on the desktop, else a pushed chat
/// (terminal for a non-Claude row). Says so when the session is gone.
Future<void> openRunSession(BuildContext context, Creds creds, String sessionId, {SessionApi? api}) async {
  final nav = Navigator.of(context);
  final messenger = ScaffoldMessenger.maybeOf(context);
  final s = await (api ?? SessionApi(dioFor(creds))).get(sessionId).catchError((_) => null);
  if (s == null || !s.canOpen) {
    messenger?.showSnackBar(const SnackBar(content: Text('That session is no longer available.')));
    return;
  }
  if (DesktopNav.openSession?.call(s) ?? false) return;
  await nav.push(sharedAxisRoute(s.kind == 'claude' ? ChatScreen(creds: creds, session: s) : TerminalScreen(creds: creds, session: s)));
}

/// The message of a thrown `Exception('x')`, without the type prefix.
String errorText(Object e) => '$e'.replaceFirst('Exception: ', '');
