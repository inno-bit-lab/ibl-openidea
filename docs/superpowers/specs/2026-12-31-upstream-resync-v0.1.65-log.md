# Upstream resync to v0.1.65: log

## Guard

```bash
for t in agent_complete CompletionScope pi_light agent_set_args extra_args SelectionHistory CompareBranches BranchComparisonEditor hasAiAttribution suggestThinking check_destinations it.innobitlab.iblopenidea process_tree extend_process_path trust_gate showUpdateOptions vcsIgnoredFiles; do
  printf '%s: ' "$t"; git grep -lF "$t" -- src src-tauri crates | wc -l
done
```

`SelectionHistory`, `CompareBranches` and `BranchComparisonEditor` also exist in upstream, so their counts prove nothing. The fork's tests in `src/features/vcs/__tests__` cover them.

## Baseline on 1bdaf16db

| Token                       | Files |
| --------------------------- | ----- |
| `agent_complete`            | 6     |
| `CompletionScope`           | 5     |
| `pi_light`                  | 3     |
| `agent_set_args`            | 8     |
| `extra_args`                | 11    |
| `SelectionHistory`          | 6     |
| `CompareBranches`           | 8     |
| `BranchComparisonEditor`    | 4     |
| `hasAiAttribution`          | 1     |
| `suggestThinking`           | 8     |
| `check_destinations`        | 1     |
| `it.innobitlab.iblopenidea` | 8     |
| `process_tree`              | 14    |
| `extend_process_path`       | 11    |
| `trust_gate`                | 4     |
| `showUpdateOptions`         | 10    |
| `vcsIgnoredFiles`           | 3     |

## Windows handle reuse test, before notify 9

`cargo test -p ide-vfs stopping_a_watch_never` on Windows with 32 logical CPUs and notify 8.2.0, run three times without the `ignore` attribute. All three failed with `threads that wait forever`:

| Run | Stuck threads |
| --- | ------------- |
| 1   | 11            |
| 2   | 3             |
| 3   | 6             |

The test is now ignored, and Task 3 enables it with notify 9.

## Stage 1: v0.1.62
