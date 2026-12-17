import 'package:dio/dio.dart';

/// `POST /tickets/:id/priority` (docs/protocols/discord-socket.md "App REST (owner actions)"):
/// owner only, settles an open `ticket_urgent` Inbox row. Separate from [TicketApi] so its
/// test fakes stay as they are.
class TicketPriorityApi {
  TicketPriorityApi(this._dio);
  final Dio _dio;

  /// Returns the priority the daemon stored.
  Future<String> set(int id, String priority) async {
    final res = await _dio.post<dynamic>('/tickets/$id/priority', data: {'priority': priority});
    final code = res.statusCode ?? 0;
    if (code >= 400) {
      final data = res.data;
      throw Exception(data is Map && data['error'] != null ? '${data['error']}' : 'HTTP $code');
    }
    final data = res.data;
    return data is Map && data['priority'] is String ? data['priority'] as String : priority;
  }
}
