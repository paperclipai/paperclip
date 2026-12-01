# Retros

Open **Retros** in Work and select **Generate retro** to review the previous seven days of finished runs. The report uses company-visible task and company-scope run metadata. It includes run outcomes, error codes, and retry relationships. It excludes private task and project runs and avoids raw logs.

The company prompt is editable from Retros. A configured Reflection Coach receives the prompt, up to 200 recent run records with failures and retries prioritized, the detected patterns, and a JSON answer format. If the Reflection Coach is unavailable, Paperclip uses built-in timeout, failure, and retry rules. A report can offer up to five changes with at most one per target.

Review the unified diff for each proposed change. Accept or reject it, or undo a decision before it enters a change batch. Applying a prompt change writes a revision of the managed agent instruction file against the reviewed base. Applying a skill change creates a backlog task assigned to an engineering agent with the reviewed patch and base version. Regenerate the retro if a target changed after review.
