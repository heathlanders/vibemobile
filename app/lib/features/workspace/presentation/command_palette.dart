import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';

/// A page the palette can open besides sessions (e.g. Multi-chat, off the rail since 79 U1).
class PaletteCommand {
  const PaletteCommand(this.label, this.icon, this.run);
  final String label;
  final IconData icon;
  final VoidCallback run;
}

/// Ctrl+K quick-open (ADR 0015): type to filter every openable session across
/// projects (same matcher as session search) and the [commands] (by label, listed
/// first); Enter or click returns the session, or runs the command and returns null.
Future<Session?> showCommandPalette(BuildContext context, Creds creds, {List<PaletteCommand> commands = const []}) async {
  final picked = await showDialog<Object>(context: context, builder: (_) => _CommandPalette(creds: creds, commands: commands));
  if (picked is PaletteCommand) picked.run();
  return picked is Session ? picked : null;
}

class _CommandPalette extends StatefulWidget {
  const _CommandPalette({required this.creds, required this.commands});
  final Creds creds;
  final List<PaletteCommand> commands;

  @override
  State<_CommandPalette> createState() => _CommandPaletteState();
}

class _CommandPaletteState extends State<_CommandPalette> {
  late final SessionApi _api = SessionApi(dioFor(widget.creds));
  late final Future<(List<Session>, Map<String, String>)> _future = _load();
  String _query = '';

  Future<(List<Session>, Map<String, String>)> _load() async {
    final sessions = await _api.allSessions();
    final projects = await _api.projects();
    return (sessions.where((s) => s.canOpen).toList(), {for (final p in projects) p.id: p.label});
  }

  @override
  Widget build(BuildContext context) {
    return Dialog(
      alignment: Alignment.topCenter,
      insetPadding: const EdgeInsets.only(top: 80, left: 24, right: 24),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 560, maxHeight: 420),
        child: FutureBuilder<(List<Session>, Map<String, String>)>(
          future: _future,
          builder: (context, snap) {
            final (sessions, names) = snap.data ?? (const <Session>[], const <String, String>{});
            final q = _query.trim().toLowerCase();
            final commands = [for (final c in widget.commands) if (c.label.toLowerCase().contains(q)) c];
            final hits = <Object>[
              ...commands,
              ...sessions.where((s) => sessionMatches(s, names[s.projectId] ?? s.projectId, _query)),
            ];
            return Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  autofocus: true,
                  decoration: const InputDecoration(
                    hintText: 'Open session…',
                    prefixIcon: Icon(Icons.search),
                    border: InputBorder.none,
                  ),
                  onChanged: (v) => setState(() => _query = v),
                  onSubmitted: (_) {
                    if (hits.isNotEmpty) Navigator.pop(context, hits.first);
                  },
                ),
                const Divider(height: 1),
                Flexible(
                  child: switch (snap) {
                    AsyncSnapshot(hasError: true) when commands.isEmpty => ErrorBody(message: '${snap.error}'),
                    AsyncSnapshot(hasData: false, hasError: false) when commands.isEmpty => const SkeletonList(rows: 4),
                    _ when hits.isEmpty => const EmptyState(icon: Icons.search_off_outlined, title: 'No matches'),
                    _ => ListView.builder(
                        shrinkWrap: true,
                        itemCount: hits.length,
                        itemBuilder: (context, i) {
                          final h = hits[i];
                          if (h is PaletteCommand) {
                            return ListTile(
                              dense: true,
                              selected: i == 0,
                              leading: Icon(h.icon),
                              title: Text(h.label),
                              subtitle: const Text('Page'),
                              onTap: () => Navigator.pop(context, h),
                            );
                          }
                          final s = h as Session;
                          return ListTile(
                            dense: true,
                            selected: i == 0, // what Enter opens
                            leading: Icon(s.kind == 'claude' ? Icons.smart_toy_outlined : Icons.terminal),
                            title: Text(s.label, overflow: TextOverflow.ellipsis),
                            subtitle: Text('${names[s.projectId] ?? s.projectId} · ${s.status}'),
                            onTap: () => Navigator.pop(context, s),
                          );
                        },
                      ),
                  },
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}
