import 'package:flutter_dev_bridge/src/core/event_bus.dart';
import 'package:flutter_dev_bridge/src/core/object_store.dart';
import 'package:flutter_dev_bridge/src/logs/log_capture.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late LogCapture logs;

  setUp(() {
    logs = LogCapture(events: EventBus(), objects: ObjectStore(), capacity: 5);
  });

  test('assigns increasing sequence numbers', () {
    final a = logs.add(BridgeLogLevel.info, 't', 'one');
    final b = logs.add(BridgeLogLevel.error, 't', 'two');
    expect(a.seq + 1, b.seq);
  });

  test('keeps only the newest entries up to capacity', () {
    for (var i = 0; i < 8; i++) {
      logs.add(BridgeLogLevel.info, 't', 'm$i');
    }
    final all = logs.query();
    expect(all.map((e) => e.message), ['m3', 'm4', 'm5', 'm6', 'm7']);
  });

  test('filters by level, tag, regex and cursor', () {
    logs.add(BridgeLogLevel.debug, 'app', 'start');
    logs.add(BridgeLogLevel.error, 'http', 'GET /boom 500');
    logs.add(BridgeLogLevel.info, 'app', 'done');
    expect(logs.query(level: 'error').single.tag, 'http');
    expect(logs.query(tags: ['app']).length, 2);
    expect(logs.query(regex: 'boom').single.message, contains('500'));
    expect(logs.query(sinceSeq: 1).map((e) => e.seq), [2, 3]);
  });

  test('applies the configured redactor to messages and errors', () {
    logs.redact = (text) => text.replaceAll(RegExp('hunter2'), '<redacted>');
    final entry = logs.add(BridgeLogLevel.info, 't', 'password hunter2', error: 'hunter2 leaked');
    expect(entry.message, 'password <redacted>');
    expect(entry.error, '<redacted> leaked');
  });

  test('resizes capacity and trims old entries', () {
    for (var i = 0; i < 5; i++) {
      logs.add(BridgeLogLevel.info, 't', 'm$i');
    }
    logs.setCapacity(2);
    expect(logs.query().map((e) => e.message), ['m3', 'm4']);
    expect(logs.capacity, 2);
  });

  test('clears the buffer', () {
    logs.add(BridgeLogLevel.info, 't', 'x');
    expect(logs.clear(), 1);
    expect(logs.query(), isEmpty);
  });
}
