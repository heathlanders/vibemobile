import 'dart:io';
import 'dart:typed_data';

import 'package:path_provider/path_provider.dart';

import '../domain/ticket.dart';

/// Where a downloaded ticket file goes: the downloads folder where the platform has one,
/// else the app's documents folder.
Future<Directory> _targetDir() async {
  try {
    final d = await getDownloadsDirectory();
    if (d != null) return d;
  } catch (_) {} // Android has no downloads directory in path_provider
  return getApplicationDocumentsDirectory();
}

/// Saves [bytes] under the sanitised [name] and returns the file. An existing file is never
/// overwritten (`name (2).ext`). The file is only written: never opened or launched.
Future<File> saveTicketFile(String name, Uint8List bytes, {Directory? dir}) async {
  final target = dir ?? await _targetDir();
  await target.create(recursive: true);
  final safe = safeFileName(name);
  final dot = safe.lastIndexOf('.');
  final stem = dot > 0 ? safe.substring(0, dot) : safe;
  final ext = dot > 0 ? safe.substring(dot) : '';
  var file = File('${target.path}${Platform.pathSeparator}$safe');
  for (var n = 2; file.existsSync(); n++) {
    file = File('${target.path}${Platform.pathSeparator}$stem ($n)$ext');
  }
  await file.writeAsBytes(bytes, flush: true);
  return file;
}
