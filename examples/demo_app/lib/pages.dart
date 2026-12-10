import 'package:flutter/material.dart';
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';

import 'main.dart' show cart, lastAction;

class HomePage extends StatelessWidget {
  const HomePage({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('flutter-bridge demo'),
        actions: [
          IconButton(
            key: const ValueKey('open_cart'),
            icon: const Icon(Icons.shopping_cart),
            onPressed: () => Navigator.of(context).pushNamed('/cart'),
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          const TextField(
            key: ValueKey('search_field'),
            decoration: InputDecoration(labelText: 'Search products'),
          ),
          const SizedBox(height: 16),
          for (final product in const ['Laptop', 'Phone', 'Tablet'])
            Card(
              child: ListTile(
                title: Text(product),
                trailing: const Icon(Icons.add),
                onTap: () {
                  cart.add(product);
                  lastAction.value = 'added $product';
                },
              ),
            ),
          const SizedBox(height: 24),
          ListenableBuilder(
            listenable: cart,
            builder: (context, _) => Text(
              'Cart: ${cart.items.length} item(s), total \$${cart.total.toStringAsFixed(2)}',
              key: const ValueKey('cart_summary'),
            ),
          ),
          ListenableBuilder(
            listenable: lastAction,
            builder: (context, _) => Text('Last action: ${lastAction.value ?? '-'}'),
          ),
          const SizedBox(height: 16),
          ElevatedButton(
            key: const ValueKey('checkout'),
            onPressed: () {
              final count = cart.items.length;
              cart.clear();
              lastAction.value = 'checked out $count item(s)';
            },
            child: const Text('Checkout'),
          ),
          const SizedBox(height: 8),
          OutlinedButton(
            onPressed: () => FlutterBridge.log('demo', 'manual log from the demo app'),
            child: const Text('Emit a bridge log'),
          ),
        ],
      ),
    );
  }
}

class CartPage extends StatelessWidget {
  const CartPage({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Cart')),
      body: ListenableBuilder(
        listenable: cart,
        builder: (context, _) => cart.items.isEmpty
            ? const Center(child: Text('The cart is empty'))
            : ListView(
                children: [
                  for (final item in cart.items)
                    ListTile(title: Text(item.name), subtitle: Text('\$${item.price}')),
                ],
              ),
      ),
    );
  }
}
