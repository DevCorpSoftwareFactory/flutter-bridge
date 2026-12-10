import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';

import 'src/harness.dart';
import 'src/ui/target.dart';

/// A [UiHarness] backed by a WidgetTester, for integration tests.
///
/// Import this only from test code: it depends on `flutter_test`.
///
/// ```dart
/// testWidgets('flows', (tester) async {
///   await tester.pumpWidget(const App());
///   FlutterBridge.init(flows: flows, harness: WidgetTesterHarness(tester));
/// });
/// ```
class WidgetTesterHarness implements UiHarness {
  WidgetTesterHarness(this.tester);

  final WidgetTester tester;

  Finder _finder(UiTarget target) {
    switch (target.by) {
      case 'key':
        // ValueKey equality compares runtimeType, so a ValueKey<dynamic> never
        // matches a ValueKey<String>. Match the string value instead, like the
        // element-tree resolver does.
        return find.byWidgetPredicate((widget) {
          final key = widget.key;
          if (key == null) return false;
          if (key is ValueKey) return key.value.toString() == target.value;
          return key.toString().contains(target.value);
        }, description: 'widget with key "${target.value}"');
      case 'text':
        return target.exact ? find.text(target.value) : find.textContaining(target.value);
      case 'semantics':
        return find.bySemanticsLabel(target.exact ? target.value : RegExp(RegExp.escape(target.value)));
      case 'type':
        return find.byWidgetPredicate(
          (w) => target.exact
              ? w.runtimeType.toString() == target.value
              : w.runtimeType.toString().toLowerCase().contains(target.value.toLowerCase()),
        );
      case 'offset':
        final parts = target.value.split(',').map((p) => double.parse(p.trim())).toList();
        return find.byWidgetPredicate((w) => false, description: 'offset (${parts[0]},${parts[1]})');
      default:
        throw ArgumentError('unsupported harness selector ${target.by}');
    }
  }

  Offset? _offset(UiTarget target) {
    if (target.by != 'offset') return null;
    final parts = target.value.split(',').map((p) => double.parse(p.trim())).toList();
    return Offset(parts[0], parts[1]);
  }

  Finder _withIndex(UiTarget target, Finder finder) {
    if (target.index == null) return finder;
    return finder.at(target.index!);
  }

  @override
  Future<void> tap(UiTarget target) async {
    final offset = _offset(target);
    if (offset != null) {
      await tester.tapAt(offset);
    } else {
      final finder = _withIndex(target, _finder(target));
      await _ensureVisible(target, finder);
      await tester.tap(finder);
    }
    await pumpAndSettle();
  }

  Future<void> _ensureVisible(UiTarget target, Finder finder) async {
    try {
      if (finder.evaluate().isNotEmpty) await tester.ensureVisible(finder);
    } catch (error) {
      // Not inside a scrollable (or off-stage): tap as-is, but leave a trail
      // naming the selector that could not be scrolled into view.
      debugPrint('flutter_dev_bridge: ensureVisible failed for ${target.by}="${target.value}": $error');
    }
  }

  @override
  Future<void> longPress(UiTarget target, Duration duration) async {
    final offset = _offset(target);
    if (offset != null) {
      final gesture = await tester.startGesture(offset);
      await tester.pump(duration);
      await gesture.up();
    } else {
      final finder = _withIndex(target, _finder(target));
      await _ensureVisible(target, finder);
      await tester.longPress(finder);
    }
    await pumpAndSettle();
  }

  @override
  Future<void> drag(UiTarget target, Offset delta) async {
    final offset = _offset(target);
    final start = offset ?? tester.getCenter(_withIndex(target, _finder(target)));
    await tester.dragFrom(start, delta);
    await pumpAndSettle();
  }

  @override
  Future<void> scroll(UiTarget? target, Offset delta, UiTarget? untilVisible) async {
    final finder = untilVisible == null ? find.byType(Scrollable) : _finder(untilVisible);
    if (untilVisible != null) {
      await tester.scrollUntilVisible(finder.first, -delta.dy, scrollable: find.byType(Scrollable).first);
    } else if (target != null) {
      await tester.drag(_withIndex(target, _finder(target)), delta);
    } else {
      await tester.drag(find.byType(Scrollable).first, delta);
    }
    await pumpAndSettle();
  }

  @override
  Future<void> enterText(UiTarget? target, String text, {bool submit = false}) async {
    final finder = target == null ? find.byType(EditableText).first : _withIndex(target, _finder(target));
    await tester.enterText(finder, text);
    if (submit) await tester.testTextInput.receiveAction(TextInputAction.done);
    await pumpAndSettle();
  }

  @override
  Future<void> pressKey(String key) async {
    final mapped = switch (key.toLowerCase()) {
      'enter' => LogicalKeyboardKey.enter,
      'tab' => LogicalKeyboardKey.tab,
      'escape' => LogicalKeyboardKey.escape,
      'backspace' => LogicalKeyboardKey.backspace,
      'arrowup' => LogicalKeyboardKey.arrowUp,
      'arrowdown' => LogicalKeyboardKey.arrowDown,
      'arrowleft' => LogicalKeyboardKey.arrowLeft,
      'arrowright' => LogicalKeyboardKey.arrowRight,
      'space' => LogicalKeyboardKey.space,
      _ => LogicalKeyboardKey(key.codeUnitAt(0)),
    };
    await tester.sendKeyEvent(mapped);
    await pumpAndSettle();
  }

  @override
  Future<void> pumpAndSettle() async {
    await tester.pumpAndSettle();
  }
}
