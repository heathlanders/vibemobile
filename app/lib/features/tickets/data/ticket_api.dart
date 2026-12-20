import 'dart:typed_data';

import 'package:dio/dio.dart';

import '../../sessions/domain/session.dart';
import '../domain/ticket.dart';

/// Ticket read routes (docs/protocols/discord-socket.md "App REST (read)"). Bearer-gated
/// like every route; the [Dio] comes from `dioFor` (4xx returned, not thrown). Ids go into
/// paths, so each is percent-encoded.
class TicketApi {
  TicketApi(this._dio);
  final Dio _dio;

  Future<List<TicketRow>> list(String projectId, {bool includeRejected = false}) async {
    final res = await _dio.get<dynamic>(
      '/projects/${Uri.encodeComponent(projectId)}/tickets',
      queryParameters: {if (includeRejected) 'include': 'rejected'},
    );
    _check(res);
    return [for (final j in (res.data as List?) ?? const []) ?TicketRow.tryParse(j)];
  }

  Future<Map<String, TicketCount>> counts() async {
    final res = await _dio.get<dynamic>('/tickets/counts');
    _check(res);
    final out = <String, TicketCount>{};
    for (final j in (res.data as List?) ?? const []) {
      if (j is Map && j['projectId'] is String) {
        out[j['projectId'] as String] = TicketCount(j['projectId'] as String, (j['open'] as num?)?.toInt() ?? 0, (j['waiting'] as num?)?.toInt() ?? 0);
      }
    }
    return out;
  }

  /// Null when the ticket does not exist.
  Future<TicketDetail?> get(int id, {int? before, int? limit}) async {
    final res = await _dio.get<dynamic>('/tickets/$id', queryParameters: {'before': ?before, 'limit': ?limit});
    if (res.statusCode == 404) return null;
    _check(res);
    return TicketDetail.tryParse(res.data);
  }

  Future<List<TicketRow>> search(String q, {String? project, int limit = 20}) async {
    final res = await _dio.get<dynamic>('/tickets/search', queryParameters: {'q': q, 'project': ?project, 'limit': limit});
    if (res.statusCode == 400) return const []; // nothing searchable in the query
    _check(res);
    return [for (final j in (res.data as List?) ?? const []) ?TicketRow.tryParse(j)];
  }

  /// The file's bytes, fetched with the bearer token. Never rendered or opened by the daemon.
  Future<Uint8List> attachment(int ticketId, String fileId) async {
    final res = await _dio.get<List<int>>(
      '/tickets/$ticketId/attachments/${Uri.encodeComponent(fileId)}',
      options: Options(responseType: ResponseType.bytes, receiveTimeout: const Duration(minutes: 2)),
    );
    _check(res);
    return Uint8List.fromList(res.data ?? const []);
  }

  // ---- owner actions (docs/protocols/discord-socket.md "App REST (owner actions)") ----

  /// Moves the ticket with an owner op (approved, rejected, needs_info, ready_for_review,
  /// confirmed, still_broken, force_close, close_built, ...). Returns the new state; 409 throws `bad_transition`.
  Future<String> setState(int id, String op) async {
    final res = await _dio.post<dynamic>('/tickets/$id/state', data: {'op': op});
    _check(res);
    return '${(res.data as Map)['state']}';
  }

  /// Build in chat: the daemon starts a NEW session in plan mode with the ticket framed as
  /// data as its first prompt. There is no mode parameter. [model] is the picker's choice.
  Future<Session> build(int id, {String? model}) async {
    final res = await _dio.post<Map<String, dynamic>>('/tickets/$id/build', data: {'model': ?model});
    _check(res);
    return Session.fromJson(res.data!);
  }

  /// Make Task: [title] and [body] are the owner's text; the daemon adds a `Ticket #N` line.
  Future<String> makeTask(int id, {required String title, required String body}) async {
    final res = await _dio.post<dynamic>('/tickets/$id/task', data: {'title': title, 'body': body});
    _check(res);
    return '${(res.data as Map)['taskId']}';
  }

  /// Queues a text reply for the bot to post in the ticket's Discord channel.
  Future<void> reply(int id, String text) async => _check(await _dio.post<dynamic>('/tickets/$id/reply', data: {'text': text}));

  /// File a ticket from the app: it starts approved. Returns its `{id, number}`.
  Future<({int id, int number})> create(String projectId, {required String type, required String title, required String summary, required String text}) async {
    final res = await _dio.post<dynamic>(
      '/projects/${Uri.encodeComponent(projectId)}/tickets',
      data: {'type': type, 'title': title, 'summary': summary, 'text': text},
    );
    _check(res);
    final j = res.data as Map;
    return (id: j['id'] as int, number: j['number'] as int);
  }

  void _check(Response<dynamic> res) {
    final code = res.statusCode ?? 0;
    if (code >= 400) {
      final data = res.data;
      final err = data is Map && data['error'] != null ? '${data['error']}' : 'HTTP $code';
      throw Exception(_readable[err] ?? err);
    }
  }

  // The daemon's error codes, said plainly.
  static const _readable = {
    'task_exists': 'This ticket already has a Task.',
    'bad_transition': "That isn't allowed from the ticket's current state.",
    'no_channel': 'This ticket has no Discord channel yet.',
    'not_built': 'This ticket is not marked built.',
  };
}
