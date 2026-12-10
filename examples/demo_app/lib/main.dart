import 'package:flutter/material.dart';
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';

import 'cart.dart';
import 'pages.dart';

final CartModel cart = CartModel();
final ValueNotifier<String?> lastAction = ValueNotifier<String?>(null);

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final flows = FlowRegistry();
  await flows.loadFromAssets(['assets/flows/smoke.yaml']);

  runApp(const DemoApp());

  // The bridge is only active outside release builds.
  FlutterBridge.init(
    config: FlutterBridgeConfig(
      appName: 'demo_app',
      packageName: 'com.example.demo_app',
      version: '1.0.0+1',
      flutterVersion: '3.47.4',
      allowStateWrite: true,
    ),
    state: StateRegistry()
      ..register(
        'cart.items',
        read: () => cart.items.map((i) => i.toJson()).toList(),
        listen: (onChange) {
          cart.addListener(onChange);
          return;
        },
      )
      ..register('cart.total', read: () => cart.total, listen: (onChange) => cart.addListener(onChange))
      ..register(
        'lastAction',
        read: () => lastAction.value,
        write: (value) => lastAction.value = value as String?,
      ),
    actions: ActionRegistry()
      ..register(
        'addToCart',
        (args) {
          final name = (args['name'] as String?) ?? 'Laptop';
          cart.add(name);
          lastAction.value = 'added $name';
          return cart.items.length;
        },
        description: 'Adds an item to the cart',
        argsSchema: {
          'type': 'object',
          'properties': {'name': {'type': 'string'}},
        },
      )
      ..register(
        'checkout',
        (args) {
          final count = cart.items.length;
          cart.clear();
          lastAction.value = 'checked out $count item(s)';
          return {'checkedOut': count};
        },
        description: 'Checks out the cart',
      ),
    flows: flows,
    net: NetCapture(),
  );
}

class DemoApp extends StatelessWidget {
  const DemoApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'flutter-bridge demo',
      navigatorObservers: [FlutterBridge.instance.navigatorObserver],
      theme: ThemeData(colorSchemeSeed: Colors.teal, useMaterial3: true),
      routes: {
        '/': (context) => const HomePage(),
        '/cart': (context) => const CartPage(),
      },
    );
  }
}
