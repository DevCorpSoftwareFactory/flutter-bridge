import 'package:flutter/material.dart';
import 'package:flutter_dev_bridge/src/core/envelope.dart';
import 'package:flutter_dev_bridge/src/ui/target.dart';
import 'package:flutter_dev_bridge/src/ui/ui_driver.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  Widget app(Widget child) => MaterialApp(home: Scaffold(body: Center(child: child)));

  testWidgets('resolves by key, text and type and taps the real widget', (tester) async {
    var taps = 0;
    await tester.pumpWidget(app(ElevatedButton(
      key: const ValueKey('go'),
      onPressed: () => taps++,
      child: const Text('Go'),
    )));
    final driver = UiDriver();
    for (final target in [
      UiTarget(by: 'key', value: 'go'),
      UiTarget(by: 'text', value: 'Go'),
      UiTarget(by: 'type', value: 'ElevatedButton'),
    ]) {
      final resolved = driver.resolveOne(target);
      await tester.runAsync(() => driver.tap(resolved.center));
      await tester.pump();
      expect(taps, greaterThan(0), reason: 'target ${target.describe()}');
      taps = 0;
    }
  });

  testWidgets('ambiguous selectors fail with candidates', (tester) async {
    await tester.pumpWidget(app(const Column(children: [Text('Same'), Text('Same')])));
    final driver = UiDriver();
    try {
      driver.resolveOne(UiTarget(by: 'text', value: 'Same'));
      fail('should be ambiguous');
    } on BridgeException catch (e) {
      expect(e.code, BridgeErrorCode.targetAmbiguous);
      expect((e.details!['candidates'] as List).length, 2);
    }
    expect(driver.resolveOne(UiTarget(by: 'text', value: 'Same', index: 1)), isNotNull);
  });

  testWidgets('unknown targets are NOT_FOUND', (tester) async {
    await tester.pumpWidget(app(const Text('Hello')));
    final driver = UiDriver();
    expect(
      () => driver.resolveOne(UiTarget(by: 'text', value: 'Missing')),
      throwsA(isA<BridgeException>().having((e) => e.code, 'code', BridgeErrorCode.notFound)),
    );
  });

  testWidgets('enters text into a text field', (tester) async {
    final controller = TextEditingController();
    addTearDown(controller.dispose);
    await tester.pumpWidget(app(TextField(key: const ValueKey('field'), controller: controller)));
    final driver = UiDriver();
    await tester.runAsync(
      () => driver.enterText(target: UiTarget(by: 'key', value: 'field'), text: 'hola mundo'),
    );
    await tester.pump();
    expect(controller.text, 'hola mundo');
    expect(controller.selection.baseOffset, 'hola mundo'.length);
  });

  testWidgets('enterText triggers onChanged and onSubmitted like a user', (tester) async {
    final controller = TextEditingController();
    addTearDown(controller.dispose);
    var changed = '';
    var submitted = 0;
    await tester.pumpWidget(app(TextField(
      key: const ValueKey('field'),
      controller: controller,
      onChanged: (value) => changed = value,
      onSubmitted: (_) => submitted++,
    )));
    final driver = UiDriver();
    await tester.runAsync(
      () => driver.enterText(target: UiTarget(by: 'key', value: 'field'), text: 'typed', submit: true),
    );
    await tester.pump();
    expect(controller.text, 'typed');
    expect(changed, 'typed');
    expect(submitted, 1);
  });

  testWidgets('offset targets resolve to a position', (tester) async {
    await tester.pumpWidget(app(const SizedBox(width: 100, height: 100)));
    final driver = UiDriver();
    final resolved = driver.resolveOne(UiTarget(by: 'offset', value: '10,20'));
    expect(resolved.center, const Offset(10, 20));
  });

  testWidgets('rejects malformed offset targets', (tester) async {
    await tester.pumpWidget(app(const SizedBox()));
    final driver = UiDriver();
    expect(
      () => driver.resolveOne(UiTarget(by: 'offset', value: 'nope')),
      throwsA(isA<BridgeException>().having((e) => e.code, 'code', BridgeErrorCode.badRequest)),
    );
  });

  testWidgets('semantics labels resolve after enabling semantics', (tester) async {
    final handle = tester.ensureSemantics();
    await tester.pumpWidget(app(Semantics(container: true, label: 'Submit order', button: true, child: const SizedBox(width: 100, height: 40))));
    final driver = UiDriver();
    // Semantics is already enabled by the tester, so resolution is immediate
    // (resolveOneAsync would wait a real delay under fake async).
    final resolved = driver.resolveOne(UiTarget(by: 'semantics', value: 'Submit order'));
    expect(resolved.semanticsId, isNotNull);
    expect(resolved.rect.isEmpty, isFalse);
    handle.dispose();
  });
}
