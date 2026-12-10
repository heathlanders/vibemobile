import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../sessions/domain/session.dart';
import '../data/discord_admin_api.dart';

/// Discord front door admin (proposal 75 G10): which Discord server this project's tickets
/// come from, and who may do what there. Only the owner's paired device reaches these routes.
class DiscordAdminScreen extends StatefulWidget {
  const DiscordAdminScreen({super.key, required this.creds, required this.project, this.api});
  final Creds creds;
  final Project project;

  /// Tests inject a fake; the app builds one from [creds].
  final DiscordAdminApi? api;

  @override
  State<DiscordAdminScreen> createState() => _DiscordAdminScreenState();
}

class _DiscordAdminScreenState extends State<DiscordAdminScreen> {
  late final DiscordAdminApi _api = widget.api ?? DiscordAdminApi(dioFor(widget.creds));
  final _guild = TextEditingController();
  final _user = TextEditingController();
  String _newRole = 'collaborator';
  String? _mapped;
  List<DiscordMember> _members = const [];
  bool _loaded = false;
  bool _busy = false;
  String? _error;

  String get _pid => widget.project.id;

  @override
  void initState() {
    super.initState();
    _refresh();
  }

  @override
  void dispose() {
    _guild.dispose();
    _user.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    try {
      final (guild, members) = await _api.get(_pid);
      if (!mounted) return;
      setState(() {
        _mapped = guild;
        _members = members;
        _guild.text = guild ?? '';
        _loaded = true;
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _loaded = true;
          _error = '$e'.replaceFirst('Exception: ', '');
        });
      }
    }
  }

  /// Run one admin call, then reload; a failure shows its readable message.
  Future<void> _run(Future<void> Function() call) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await call();
      await _refresh();
    } catch (e) {
      if (mounted) {
        setState(() => _error = '$e'.replaceFirst('Exception: ', ''));
        await _refresh(); // show the server's current state (a 409 means it differs from what was assumed)
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  String? get _guildProblem {
    final g = _guild.text.trim();
    return g.isEmpty || isSnowflake(g) ? null : 'A Discord server id is 17 to 20 digits.';
  }

  String? get _userProblem {
    final u = _user.text.trim();
    return u.isEmpty || isSnowflake(u) ? null : 'A Discord user id is 17 to 20 digits.';
  }

  static const _roleItems = [
    DropdownMenuItem(value: 'owner', child: Text('Owner')),
    DropdownMenuItem(value: 'collaborator', child: Text('Collaborator')),
  ];

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final canSetGuild = _loaded && !_busy && isSnowflake(_guild.text.trim()) && _guild.text.trim() != _mapped;
    final canAdd = _loaded && !_busy && _mapped != null && isSnowflake(_user.text.trim());
    return Scaffold(
      appBar: AppBar(title: Text('Discord · ${widget.project.label}')),
      body: ListView(
        padding: const EdgeInsets.all(Spacing.lg),
        children: [
          Text('Server', style: theme.textTheme.titleMedium),
          const SizedBox(height: Spacing.sm),
          TextField(
            controller: _guild,
            enabled: _loaded && !_busy,
            keyboardType: TextInputType.number,
            autocorrect: false,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(
              labelText: 'Discord server id',
              helperText: _mapped == null ? 'Not mapped. Tickets from Discord need a server.' : 'Changing or removing it drops its members.',
              errorText: _guildProblem,
            ),
          ),
          const SizedBox(height: Spacing.sm),
          OverflowBar(
            alignment: MainAxisAlignment.start,
            spacing: Spacing.sm,
            children: [
              FilledButton(
                onPressed: canSetGuild ? () => _run(() => _api.setGuild(_pid, _guild.text.trim())) : null,
                child: Text(_mapped == null ? 'Map server' : 'Change server'),
              ),
              if (_mapped != null) TextButton(onPressed: _busy ? null : () => _run(() => _api.setGuild(_pid, null)), child: const Text('Unmap')),
            ],
          ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(top: Spacing.md),
              child: Text(_error!, style: TextStyle(color: theme.colorScheme.error)),
            ),
          const SizedBox(height: Spacing.xl),
          Text('Members', style: theme.textTheme.titleMedium),
          const SizedBox(height: Spacing.xs),
          if (!_loaded) const LinearProgressIndicator(),
          if (_loaded && _members.isEmpty)
            Text(_mapped == null ? 'Map a server to add members.' : 'No members yet. Only members can file or answer tickets.', style: theme.textTheme.bodySmall),
          for (final m in _members)
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: Text(m.user),
              trailing: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  DropdownButton<String>(
                    value: m.role,
                    items: _roleItems,
                    onChanged: _busy ? null : (r) => r == null || r == m.role ? null : _run(() => _api.setMember(_pid, m.user, r)),
                  ),
                  IconButton(
                    tooltip: 'Remove',
                    icon: const Icon(Icons.person_remove_outlined),
                    onPressed: _busy ? null : () => _run(() => _api.removeMember(_pid, m.user)),
                  ),
                ],
              ),
            ),
          const SizedBox(height: Spacing.md),
          TextField(
            controller: _user,
            enabled: _loaded && !_busy && _mapped != null,
            keyboardType: TextInputType.number,
            autocorrect: false,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(labelText: 'Add a Discord user id', errorText: _userProblem),
          ),
          const SizedBox(height: Spacing.sm),
          Row(
            children: [
              DropdownButton<String>(value: _newRole, items: _roleItems, onChanged: (r) => setState(() => _newRole = r ?? _newRole)),
              const SizedBox(width: Spacing.md),
              FilledButton(
                onPressed: canAdd
                    ? () async {
                        final u = _user.text.trim();
                        await _run(() => _api.setMember(_pid, u, _newRole));
                        if (mounted && _error == null) _user.clear();
                      }
                    : null,
                child: const Text('Add'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
