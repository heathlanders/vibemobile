import 'package:dio/dio.dart';

/// REST client for the push surface (ADR 0013). Bearer-gated like every other
/// route; the [Dio] comes from `dioFor` (4xx returned, not thrown).
class PushApi {
  PushApi(this._dio);
  final Dio _dio;

  /// Register this device's FCM token so the daemon can wake it.
  Future<void> registerToken(String token) => _dio.post<void>('/devices/fcm', data: {'token': token});

  /// What a session is waiting on right now: `{title, permissions, dialogs}`.
  /// Null when the session is gone.
  Future<Map<String, dynamic>?> pending(String sessionId) async {
    final res = await _dio.get<Map<String, dynamic>>('/sessions/${Uri.encodeComponent(sessionId)}/pending');
    return res.statusCode == 200 ? res.data : null;
  }

  /// A ticket's title (cleaned by the caller), or null when it is gone. `limit=1` keeps the
  /// reply small: only the title is wanted.
  Future<String?> ticketTitle(String ticketId) async {
    final res = await _dio.get<Map<String, dynamic>>('/tickets/${Uri.encodeComponent(ticketId)}', queryParameters: {'limit': 1});
    final Object? t = res.statusCode == 200 ? (res.data ?? const {})['ticket'] : null;
    return t is Map && t['title'] is String ? t['title'] as String : null;
  }

  /// Answer a permission request. Returns the HTTP status: 204 ok, 410 when the
  /// request already timed out or was answered elsewhere.
  Future<int?> answerPermission(String sessionId, String toolUseID, bool allow) async {
    final res = await _dio.post<void>('/sessions/${Uri.encodeComponent(sessionId)}/permission', data: {'toolUseID': toolUseID, 'allow': allow});
    return res.statusCode;
  }

  /// Answer a question dialog. Same status contract as [answerPermission].
  Future<int?> answerDialog(String sessionId, String dialogId, Map<String, dynamic> result) async {
    final res = await _dio.post<void>(
      '/sessions/${Uri.encodeComponent(sessionId)}/dialog',
      data: {'dialogId': dialogId, 'completed': true, 'result': result},
    );
    return res.statusCode;
  }
}
