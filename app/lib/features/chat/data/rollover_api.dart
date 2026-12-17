import 'package:dio/dio.dart';

/// Outcome of `POST /sessions/:id/rollover` (proposal 81 H3).
enum RolloverStart {
  /// 202: the daemon runs handoff → /clear → resume in this session; progress arrives on the WS.
  started,

  /// 404: a daemon without the route (or an unknown session) — the app falls back to the H1 path.
  unsupported,

  /// Any other refusal (409 mid-turn / not running, 400 engine); [RolloverResult.error] says why.
  refused,
}

class RolloverResult {
  const RolloverResult(this.status, [this.error]);
  final RolloverStart status;
  final String? error;

  factory RolloverResult.fromResponse(int? code, Object? body) {
    if (code == 202) return const RolloverResult(RolloverStart.started);
    if (code == 404) return const RolloverResult(RolloverStart.unsupported);
    final msg = body is Map ? body['error'] as String? : null;
    return RolloverResult(RolloverStart.refused, msg ?? 'could not start ($code)');
  }
}

/// REST client for the in-place rollover. 4xx passes through `validateStatus`.
class RolloverApi {
  RolloverApi(this._dio);
  final Dio _dio;

  Future<RolloverResult> start(String sessionId) async {
    final res = await _dio.post<Object?>('/sessions/$sessionId/rollover');
    return RolloverResult.fromResponse(res.statusCode, res.data);
  }
}
