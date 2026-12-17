import 'package:shared_preferences/shared_preferences.dart';

/// Remembers the desktop workspace's open tabs (ADR 0015) so a relaunch
/// restores them. Same SharedPreferences pattern as MultiChatPrefs; dead or
/// deleted ids are pruned on load by the workspace screen.
class WorkspacePrefs {
  static const _idsKey = 'workspace_tab_ids';
  static const _activeKey = 'workspace_active_id';
  static const _hiddenKey = 'workspace_hidden_session_ids';

  static Future<(List<String>, String?)> load() async {
    final prefs = await SharedPreferences.getInstance();
    return (prefs.getStringList(_idsKey) ?? const <String>[], prefs.getString(_activeKey));
  }

  static Future<void> save(List<String> ids, String? active) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setStringList(_idsKey, ids);
    if (active == null) {
      await prefs.remove(_activeKey);
    } else {
      await prefs.setString(_activeKey, active);
    }
  }

  /// Old sessions the user cleared from the sidebar (proposal 79 U1). Local
  /// only: the sessions stay on the server.
  static Future<Set<String>> hiddenSessions() async {
    final prefs = await SharedPreferences.getInstance();
    return (prefs.getStringList(_hiddenKey) ?? const <String>[]).toSet();
  }

  /// Adds [ids] to the hidden set ([hide]) or removes them; returns the new set.
  /// Read-modify-write so each project's sidebar list only touches its own ids.
  static Future<Set<String>> setHidden(Iterable<String> ids, {required bool hide}) async {
    final prefs = await SharedPreferences.getInstance();
    final set = (prefs.getStringList(_hiddenKey) ?? const <String>[]).toSet();
    hide ? set.addAll(ids) : set.removeAll(ids);
    await prefs.setStringList(_hiddenKey, set.toList());
    return set;
  }
}
