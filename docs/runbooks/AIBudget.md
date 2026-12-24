# AIBudget

The AI cost more than 80% of the daily budget in 24 hours. The budget of Rs 500 in the rule is a placeholder. Nothing in the app stops at the budget.

Check first:

1. **More tenders?** `nivida_processor_tenders_total`: a new source brings many at once.
2. **Longer or repeated calls?** `nivida_ai_tokens_total` per tender, and AIErrors: failed answers cost money too.
3. **Stop it** if needed: pause the source, or lower the spend limit in the Claude Console.
