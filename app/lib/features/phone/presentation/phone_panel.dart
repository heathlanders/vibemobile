import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/session_attention.dart';
import '../../../core/spacing.dart';
import '../../../core/widgets.dart';
import '../../inbox/data/inbox_notifier.dart';
import '../../inbox/domain/inbox_item.dart';
import '../../inbox/presentation/inbox_view.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';

/// Rail selection meaning the Inbox: what needs you across all projects, then running sessions.
const phoneLiveId = '__live';

/// Width of the project rail (Discord's server list).
const phoneRailWidth = 72.0;

typedef PhoneCreate = void Function(String kind, {String? preset, bool worktree});

/// The navigation panel behind the content: project rail on the left, the
/// selected project's sessions (or the Inbox) beside it.
class PhonePanel extends ConsumerWidget {
  const PhonePanel({
    super.key,
    required this.projects,
    required this.sessions,
    required this.error,
    required this.selected,
    required this.titles,
    required this.presets,
    required this.activeSessionId,
    required this.onSelect,
    required this.onOpen,
    required this.onOpenItem,
    required this.onCreate,
    required this.onNewProject,
    required this.onNotes,
    required this.onTickets,
    required this.onFiles,
    required this.onRefresh,
  });

  /// Null while the first load is in flight.
  final List<Project>? projects;
  final List<Session> sessions;
  final String? error;
  final String selected; // a project id or [phoneLiveId]
  final Map<String, String> titles; // live chat titles by session id
  final List<AgentPreset> presets;
  final String? activeSessionId;
  final void Function(String) onSelect;
  final void Function(Session) onOpen;
  final void Function(InboxItem) onOpenItem;
  final PhoneCreate onCreate;
  final VoidCallback onNewProject;
  final void Function(Project) onNotes;
  final void Function(Project) onTickets;
  final void Function(Project) onFiles;
  final Future<void> Function() onRefresh;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final inbox = ref.watch(inboxProvider);
    final scheme = Theme.of(context).colorScheme;
    final all = projects ?? const <Project>[];
    final project = all.where((p) => p.id == selected).firstOrNull;
    final liveCounts = <String, int>{};
    for (final s in sessions.where((s) => s.isLive)) {
      liveCounts[s.projectId] = (liveCounts[s.projectId] ?? 0) + 1;
    }
    return SafeArea(
      bottom: false,
      child: Row(
        children: [
          SizedBox(
            width: phoneRailWidth,
            child: Material(
              color: scheme.surfaceContainerLow,
              child: Column(
                children: [
                  Expanded(
                    child: ListView(
                      padding: const EdgeInsets.symmetric(vertical: Spacing.sm),
                      children: [
                        _RailItem(
                          tooltip: 'Inbox',
                          selected: selected == phoneLiveId,
                          badge: inbox.unread,
                          onTap: () => onSelect(phoneLiveId),
                          icon: Icons.inbox_outlined,
                        ),
                        const Padding(
                          padding: EdgeInsets.symmetric(horizontal: Spacing.lg, vertical: Spacing.xs),
                          child: Divider(height: 1),
                        ),
                        for (final p in all)
                          _RailItem(
                            tooltip: p.label,
                            selected: p.id == selected,
                            badge: liveCounts[p.id] ?? 0,
                            badgeColor: scheme.primary,
                            onTap: () => onSelect(p.id),
                            initials: _initials(p.label),
                          ),
                      ],
                    ),
                  ),
                  _RailItem(tooltip: 'New project', selected: false, onTap: onNewProject, icon: Icons.add),
                  const SizedBox(height: Spacing.sm),
                ],
              ),
            ),
          ),
          Expanded(
            child: Material(
              color: scheme.surfaceContainer,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _Header(
                    title: selected == phoneLiveId ? 'Inbox' : (project?.label ?? ''),
                    subtitle: selected == phoneLiveId ? 'Needs you and running sessions' : project?.gitBranch,
                    actions: [
                      if (project != null && presets.isNotEmpty)
                        PopupMenuButton<AgentPreset>(
                          tooltip: 'Start an agent CLI',
                          icon: const Icon(Icons.rocket_launch_outlined),
                          onSelected: (p) => onCreate('terminal', preset: p.id),
                          itemBuilder: (_) => [for (final p in presets) PopupMenuItem(value: p, child: Text(p.label))],
                        ),
                      if (project != null)
                        IconButton(
                          tooltip: 'Notes',
                          icon: const Icon(Icons.sticky_note_2_outlined),
                          onPressed: () => onNotes(project),
                        ),
                      if (project != null)
                        IconButton(
                          tooltip: 'Tickets',
                          icon: const Icon(Icons.confirmation_number_outlined),
                          onPressed: () => onTickets(project),
                        ),
                      if (project != null)
                        IconButton(
                          tooltip: 'Files',
                          icon: const Icon(Icons.folder_outlined),
                          onPressed: () => onFiles(project),
                        ),
                    ],
                  ),
                  if (project != null) _Actions(onCreate: onCreate),
                  const Divider(height: 1),
                  Expanded(child: _list(context, inbox.sessionsNeedingYou)),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _list(BuildContext context, Set<String> needingYou) {
    if (error != null && projects == null) return ErrorBody(message: error!);
    if (projects == null) return const SkeletonList(rows: 5);
    if (selected == phoneLiveId) {
      return InboxView(
        projects: projects!,
        sessions: sessions,
        titles: titles,
        activeSessionId: activeSessionId,
        onOpenItem: onOpenItem,
        onOpenSession: onOpen,
        onRefresh: onRefresh,
      );
    }
    final rows = sessions.where((s) => s.projectId == selected && s.canOpen).toList()
      ..sort((a, b) {
        final byLive = (b.isLive ? 1 : 0) - (a.isLive ? 1 : 0);
        return byLive != 0 ? byLive : b.createdAt.compareTo(a.createdAt);
      });
    return RefreshIndicator(
      onRefresh: onRefresh,
      child: rows.isEmpty
          ? ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              children: const [
                SizedBox(
                  height: 280,
                  child: EmptyState(
                    icon: Icons.chat_bubble_outline,
                    title: 'No sessions yet',
                    hint: 'Start a chat or a terminal above.',
                  ),
                ),
              ],
            )
          : ListView.builder(
              physics: const AlwaysScrollableScrollPhysics(),
              itemCount: rows.length,
              itemBuilder: (context, i) {
                final s = rows[i];
                return _SessionTile(
                  session: s,
                  title: titles[s.id] ?? s.label,
                  subtitle: s.externalStatus != null ? 'on PC' : s.worktreeBranch,
                  needsYou: needingYou.contains(s.id),
                  selected: s.id == activeSessionId,
                  onTap: () => onOpen(s),
                );
              },
            ),
    );
  }
}

/// "demo-app" -> "DA", "docs" -> "D".
String _initials(String name) {
  final words = name.split(RegExp(r'[\s\-_./]+')).where((w) => w.isNotEmpty).toList();
  if (words.isEmpty) return '?';
  final letters = words.length == 1 ? words.first.substring(0, 1) : words[0].substring(0, 1) + words[1].substring(0, 1);
  return letters.toUpperCase();
}

class _RailItem extends StatelessWidget {
  const _RailItem({
    required this.tooltip,
    required this.selected,
    required this.onTap,
    this.icon,
    this.initials,
    this.badge = 0,
    this.badgeColor,
  });
  final String tooltip;
  final bool selected;
  final VoidCallback onTap;
  final IconData? icon;
  final String? initials;
  final int badge;
  final Color? badgeColor;

  static const size = 48.0;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final fg = selected ? scheme.onPrimary : scheme.onSurfaceVariant;
    // Rounded square at rest, a circle with the primary fill when selected.
    final avatar = AnimatedContainer(
      duration: Motion.fast,
      curve: Motion.enter,
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: selected ? scheme.primary : scheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(selected ? size / 2 : Radii.md),
      ),
      child: icon != null
          ? Icon(icon, color: fg)
          : Text(initials ?? '', style: Theme.of(context).textTheme.titleSmall?.copyWith(color: fg)),
    );
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: Spacing.xs),
      child: Center(
        child: Tooltip(
          message: tooltip,
          child: GestureDetector(
            onTap: onTap,
            behavior: HitTestBehavior.opaque,
            child: badgeColor == null
                // Inbox: the red pulsing unread badge.
                ? FlashingBadge(count: badge, child: avatar)
                : Badge(label: Text('$badge'), isLabelVisible: badge > 0, backgroundColor: badgeColor, child: avatar),
          ),
        ),
      ),
    );
  }
}

class _Header extends StatelessWidget {
  const _Header({required this.title, this.subtitle, this.actions = const []});
  final String title;
  final String? subtitle;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.md, Spacing.sm, Spacing.sm),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(title, style: theme.textTheme.titleLarge, maxLines: 1, overflow: TextOverflow.ellipsis),
                if (subtitle != null)
                  Text(subtitle!, style: theme.textTheme.bodySmall, maxLines: 1, overflow: TextOverflow.ellipsis),
              ],
            ),
          ),
          ...actions,
        ],
      ),
    );
  }
}

class _Actions extends StatelessWidget {
  const _Actions({required this.onCreate});
  final PhoneCreate onCreate;

  @override
  Widget build(BuildContext context) {
    // Small label and padding so "New chat" / "Terminal" fit the narrow panel without wrapping.
    final style = FilledButton.styleFrom(
      textStyle: Theme.of(context).textTheme.labelMedium,
      padding: const EdgeInsets.symmetric(horizontal: Spacing.sm),
      visualDensity: VisualDensity.compact,
    );
    return Padding(
      padding: const EdgeInsets.fromLTRB(Spacing.md, 0, Spacing.md, Spacing.sm),
      child: Row(
        children: [
          Expanded(
            child: FilledButton.tonalIcon(
              icon: const Icon(Icons.smart_toy_outlined, size: 16),
              label: const Text('New chat'),
              style: style,
              onPressed: () => onCreate('claude'),
            ),
          ),
          const SizedBox(width: Spacing.sm),
          Expanded(
            child: FilledButton.tonalIcon(
              icon: const Icon(Icons.terminal, size: 16),
              label: const Text('Terminal'),
              style: style,
              onPressed: () => onCreate('terminal'),
            ),
          ),
        ],
      ),
    );
  }
}

class _SessionTile extends StatelessWidget {
  const _SessionTile({
    required this.session,
    required this.title,
    required this.subtitle,
    required this.needsYou,
    required this.selected,
    required this.onTap,
  });
  final Session session;
  final String title;
  final String? subtitle;
  final bool needsYou;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return ListTile(
      dense: true,
      visualDensity: VisualDensity.compact,
      selected: selected,
      selectedTileColor: scheme.secondaryContainer,
      leading: Icon(
        session.kind == 'claude' ? Icons.smart_toy_outlined : Icons.terminal,
        color: session.isLive ? scheme.primary : null,
      ),
      title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
      subtitle: subtitle == null ? null : Text(subtitle!, maxLines: 1, overflow: TextOverflow.ellipsis),
      trailing: needsYou
          ? Icon(Icons.circle, size: 10, color: scheme.error, semanticLabel: 'Needs you')
          : (session.isLive ? Icon(Icons.circle, size: 10, color: scheme.primary, semanticLabel: 'Live') : null),
      onTap: onTap,
    );
  }
}
