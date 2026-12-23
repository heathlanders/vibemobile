import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/platform.dart';
import '../../../core/session_attention.dart';
import '../../../core/token_store.dart';
import '../../inbox/data/inbox_notifier.dart';
import '../../inbox/presentation/inbox_screen.dart';
import '../../prompts/presentation/prompt_list_screen.dart';
import '../../runs/presentation/runs_screen.dart';
import '../../sessions/domain/session.dart';
import '../../sessions/presentation/session_search_screen.dart';
import '../../settings/presentation/settings_screen.dart';
import '../../system/presentation/system_screen.dart';
import '../../usage/presentation/plan_usage_meter.dart';
import '../../usage/presentation/usage_screen.dart';
import '../../workspace/presentation/workspace_screen.dart';

/// Wide-window home (ADR 0015): a NavigationRail swaps the dashboard's
/// app-bar entry points into the content area instead of pushing routes. The
/// Workspace is the only project home here (proposal 79 U1): no Projects page,
/// and Multi-chat moved to the Ctrl+K palette.
/// Desktop platforms keep the shell at every width (narrow windows get the
/// compact form, below [compactBelow]); phones always keep the phone
/// layout ([DashboardScreen]); tablets only when the screen is narrow. The workspace
/// stays mounted while other pages show, so its tabs keep their sockets.
class DesktopShell extends StatefulWidget {
  const DesktopShell({super.key, required this.creds});
  final Creds creds;

  /// Window width below which desktop windows go compact (icon-only rail,
  /// sidebar behind a toggle, no split/changes pane). On phones and tablets it
  /// is the width at which the rail replaces the phone layout.
  static const compactBelow = 1000.0;

  static bool get isDesktopPlatform => switch (defaultTargetPlatform) {
        TargetPlatform.windows || TargetPlatform.linux || TargetPlatform.macOS => true,
        _ => false,
      };

  /// Whether the shell (rather than the phone dashboard) is shown. A phone
  /// never gets it, even in landscape (proposal 54).
  static bool shown(BuildContext context) {
    final size = MediaQuery.sizeOf(context);
    return isDesktopPlatform || (!isPhone(size) && size.width >= compactBelow);
  }

  static bool isCompact(BuildContext context) => MediaQuery.sizeOf(context).width < compactBelow;

  @override
  State<DesktopShell> createState() => _DesktopShellState();
}

/// Hooks the running [DesktopShell] registers so the app-level mouse
/// back/forward handler (main.dart) can drive its rail history (proposal 55).
class DesktopNav {
  static bool Function()? back;
  static bool Function()? forward;

  /// Select the Workspace page and open [Session] as a tab there (inbox rows, toasts).
  /// False when no shell is showing, so the caller pushes a route instead.
  static bool Function(Session)? openSession;

  /// Show the Workspace, whose sidebar lists the projects (proposal 79 U1).
  static bool Function()? openProjects;

  /// Set by the workspace: open a session as a tab (without switching pages).
  static void Function(Session)? openInWorkspace;
}

class _DesktopShellState extends State<DesktopShell> {
  int _index = 0;
  final _backStack = <int>[];
  final _forwardStack = <int>[];

  @override
  void initState() {
    super.initState();
    DesktopNav.back = _back;
    DesktopNav.forward = _forward;
    DesktopNav.openSession = (s) {
      final open = DesktopNav.openInWorkspace;
      if (open == null) return false;
      _select(0);
      open(s);
      return true;
    };
    DesktopNav.openProjects = () {
      _select(0);
      return true;
    };
  }

  @override
  void dispose() {
    DesktopNav.back = null;
    DesktopNav.forward = null;
    DesktopNav.openSession = null;
    DesktopNav.openProjects = null;
    super.dispose();
  }

  void _select(int i) {
    if (i == _index) return;
    setState(() {
      _backStack.add(_index);
      _forwardStack.clear();
      _index = i;
    });
  }

  bool _back() {
    if (_backStack.isEmpty) return false;
    setState(() {
      _forwardStack.add(_index);
      _index = _backStack.removeLast();
    });
    return true;
  }

  bool _forward() {
    if (_forwardStack.isEmpty) return false;
    setState(() {
      _backStack.add(_index);
      _index = _forwardStack.removeLast();
    });
    return true;
  }

  static const _usage = 5;

  late final _workspace = WorkspaceScreen(creds: widget.creds, onUsage: () => _select(_usage));

  // Pages that stay mounted once visited: coming back shows them at once, refreshed behind
  // what they already show ([ShownAware]). Search (focuses its field) and Settings start fresh.
  static const _kept = {1, 2, 3, _usage, 6};
  final _pages = <int, Widget>{};

  @override
  void didUpdateWidget(DesktopShell old) {
    super.didUpdateWidget(old);
    if (old.creds != widget.creds) _pages.clear();
  }

  Widget _page(int i) => switch (i) {
        1 => InboxScreen(creds: widget.creds),
        2 => RunsScreen(creds: widget.creds),
        3 => PromptListScreen(creds: widget.creds),
        4 => SessionSearchScreen(creds: widget.creds),
        _usage => UsageScreen(creds: widget.creds),
        6 => SystemScreen(creds: widget.creds),
        _ => SettingsScreen(creds: widget.creds),
      };

  /// Inbox icon with a flashing red count of unread open inbox rows (ADR 0033).
  Widget _inboxIcon(IconData icon) => Consumer(
        builder: (context, ref, _) => FlashingBadge(count: ref.watch(inboxProvider.select((s) => s.unread)), child: Icon(icon)),
      );

  @override
  Widget build(BuildContext context) {
    final compact = DesktopShell.isCompact(context);
    if (_kept.contains(_index)) _pages[_index] ??= _page(_index);
    return Scaffold(
      body: Row(children: [
        NavigationRail(
          selectedIndex: _index,
          onDestinationSelected: _select,
          labelType: compact ? NavigationRailLabelType.none : NavigationRailLabelType.all,
          // Max-plan 5h/7d meters, always visible (ADR 0020); tap → Usage.
          trailingAtBottom: true,
          trailing: Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: SizedBox(
              width: 72,
              child: PlanUsageMeter(creds: widget.creds, onTap: () => _select(_usage)),
            ),
          ),
          destinations: [
            const NavigationRailDestination(icon: Icon(Icons.space_dashboard_outlined), label: Text('Workspace')),
            NavigationRailDestination(icon: _inboxIcon(Icons.inbox_outlined), label: const Text('Inbox')),
            const NavigationRailDestination(icon: Icon(Icons.account_tree_outlined), label: Text('Runs')),
            const NavigationRailDestination(icon: Icon(Icons.bookmarks_outlined), label: Text('Prompts')),
            const NavigationRailDestination(icon: Icon(Icons.search), label: Text('Search')),
            const NavigationRailDestination(icon: Icon(Icons.insights_outlined), label: Text('Usage')),
            const NavigationRailDestination(icon: Icon(Icons.monitor_heart_outlined), label: Text('System')),
            const NavigationRailDestination(icon: Icon(Icons.settings_outlined), label: Text('Settings')),
          ],
        ),
        const VerticalDivider(width: 1),
        Expanded(
          child: Stack(fit: StackFit.expand, children: [
            Visibility(visible: _index == 0, maintainState: true, child: _workspace),
            for (final MapEntry(key: i, value: page) in _pages.entries)
              Visibility(
                key: ValueKey('kept-$i'),
                visible: _index == i,
                maintainState: true,
                child: ExcludeFocus(excluding: _index != i, child: page),
              ),
            if (_index != 0 && !_kept.contains(_index)) KeyedSubtree(key: ValueKey(_index), child: _page(_index)),
          ]),
        ),
      ]),
    );
  }
}
