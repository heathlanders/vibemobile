import 'package:dio/dio.dart';

/// Discord server + member admin (75 G10): `GET/PUT /projects/:id/discord`,
/// `PUT/DELETE /projects/:id/discord/members/:user`. Failures surface a readable message.
class DiscordAdminApi {
  DiscordAdminApi(this._dio);
  final Dio _dio;

  String _base(String projectId) => '/projects/${Uri.encodeComponent(projectId)}/discord';

  /// `(guild, members)`.
  Future<(String?, List<DiscordMember>)> get(String projectId) async {
    final res = await _dio.get<dynamic>(_base(projectId));
    _check(res);
    final d = res.data as Map;
    return (
      d['guild'] as String?,
      [
        for (final m in (d['members'] as List?) ?? const [])
          if (m is Map && m['user'] is String) DiscordMember(m['user'] as String, '${m['role']}'),
      ],
    );
  }

  /// Map the project to [guild], or unmap with null.
  Future<void> setGuild(String projectId, String? guild) async => _check(await _dio.put<dynamic>(_base(projectId), data: {'guild': guild}));

  Future<void> setMember(String projectId, String user, String role) async =>
      _check(await _dio.put<dynamic>('${_base(projectId)}/members/${Uri.encodeComponent(user)}', data: {'role': role}));

  Future<void> removeMember(String projectId, String user) async =>
      _check(await _dio.delete<dynamic>('${_base(projectId)}/members/${Uri.encodeComponent(user)}'));

  void _check(Response<dynamic> res) {
    final code = res.statusCode ?? 0;
    if (code >= 400) throw DiscordAdminError(discordAdminMessage(code, res.data));
  }
}

class DiscordMember {
  const DiscordMember(this.user, this.role);
  final String user;
  final String role; // owner | collaborator
}

class DiscordAdminError implements Exception {
  const DiscordAdminError(this.message);
  final String message;
  @override
  String toString() => message;
}

/// A readable line for the admin routes' errors (the 409s especially).
String discordAdminMessage(int code, Object? body) {
  final err = body is Map && body['error'] is String ? body['error'] as String : null;
  if (code == 409 && err != null && err.contains('another project')) return 'That Discord server is already mapped to another project.';
  if (code == 409) return 'Map a Discord server to this project first.';
  if (code == 404) return err != null && err.contains('member') ? 'That member is not in the list.' : 'Project not found.';
  if (code == 400 && err != null) return err;
  return 'Request failed (HTTP $code).';
}

final _snowflake = RegExp(r'^\d{17,20}$');

/// A Discord id: 17 to 20 digits (the daemon checks the same).
bool isSnowflake(String s) => _snowflake.hasMatch(s);
