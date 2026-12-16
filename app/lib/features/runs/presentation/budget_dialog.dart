import 'package:flutter/material.dart';

import '../data/runs_api.dart';
import 'run_widgets.dart';

/// Raise a spend cap (proposal 78, O1): the day's, or a task's when [taskId] is set. The
/// field starts at the current cap + 5; the daemon's 400 ("must exceed the current cap")
/// shows under the field. True when the cap was raised.
Future<bool> showRaiseBudget(BuildContext context, RunsApi api, {String? taskId, required double currentCap}) async {
  final ok = await showDialog<bool>(
    context: context,
    builder: (_) => _RaiseBudgetDialog(api: api, taskId: taskId, currentCap: currentCap),
  );
  return ok == true;
}

class _RaiseBudgetDialog extends StatefulWidget {
  const _RaiseBudgetDialog({required this.api, required this.taskId, required this.currentCap});
  final RunsApi api;
  final String? taskId;
  final double currentCap;

  @override
  State<_RaiseBudgetDialog> createState() => _RaiseBudgetDialogState();
}

class _RaiseBudgetDialogState extends State<_RaiseBudgetDialog> {
  late final _usd = TextEditingController(text: _fmt(widget.currentCap + 5));
  String? _error;
  bool _busy = false;

  static String _fmt(double v) => v == v.roundToDouble() ? v.toStringAsFixed(0) : v.toStringAsFixed(2);

  @override
  void dispose() {
    _usd.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final usd = double.tryParse(_usd.text.trim());
    if (usd == null) {
      setState(() => _error = 'Enter a number of dollars.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.api.raiseBudget(taskId: widget.taskId, usd: usd);
      if (mounted) Navigator.of(context).pop(true);
    } catch (e) {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = errorText(e);
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(widget.taskId == null ? 'Raise the day budget' : 'Raise this task\'s budget'),
      content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('Current cap: \$${_fmt(widget.currentCap)}'),
        TextField(
          controller: _usd,
          autofocus: true,
          keyboardType: const TextInputType.numberWithOptions(decimal: true),
          decoration: InputDecoration(labelText: 'New cap (USD)', prefixText: '\$', errorText: _error),
          onSubmitted: (_) => _submit(),
        ),
      ]),
      actions: [
        TextButton(onPressed: _busy ? null : () => Navigator.of(context).pop(false), child: const Text('Cancel')),
        FilledButton(onPressed: _busy ? null : _submit, child: const Text('Raise')),
      ],
    );
  }
}
