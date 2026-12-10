import 'dart:convert';

import 'package:web_socket_channel/io.dart';

import '../../../core/providers.dart';
import '../../../core/token_store.dart';

/// The `/events` socket as the inbox sees it (docs/protocols/inbox.md). An interface so
/// tests can drive it without a network.
abstract class EventsConnection {
  /// Decoded server frames (`{t: ...}`); ends when the socket closes.
  Stream<Map<String, dynamic>> get frames;
  int? get closeCode;
  void sendFocus(bool focused);
  Future<void> close();
}

typedef EventsConnector = Future<EventsConnection> Function(Creds creds);

/// Real socket: bearer header + ping like ClaudeSocket; a bad frame is dropped.
class EventsSocket implements EventsConnection {
  EventsSocket._(this._channel);
  final IOWebSocketChannel _channel;

  static Future<EventsConnection> connect(Creds creds) async {
    final channel = IOWebSocketChannel.connect(
      eventsUrl(creds.baseUrl),
      headers: {'authorization': 'Bearer ${creds.token}'},
      pingInterval: const Duration(seconds: 10),
    );
    await channel.ready; // throws on a failed upgrade (e.g. 401)
    return EventsSocket._(channel);
  }

  @override
  Stream<Map<String, dynamic>> get frames => _channel.stream.expand((event) {
        try {
          final s = event is String ? event : utf8.decode(event as List<int>);
          final j = jsonDecode(s);
          return j is Map<String, dynamic> ? [j] : const <Map<String, dynamic>>[];
        } catch (_) {
          return const <Map<String, dynamic>>[];
        }
      });

  @override
  int? get closeCode => _channel.closeCode;

  @override
  void sendFocus(bool focused) => _channel.sink.add(jsonEncode({'t': 'focus', 'focused': focused}));

  @override
  Future<void> close() => _channel.sink.close();
}
