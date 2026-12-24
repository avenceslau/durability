//! Runs migration SQL from untrusted source against an empty in-memory database.

use super::{Migration, SchemaVersion};
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::limits::Limit;
use rusqlite::{config::DbConfig, Connection, ErrorCode};
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const EXECUTION_TIMEOUT: Duration = Duration::from_secs(3);
const INSTRUCTIONS_BETWEEN_TIMEOUT_CHECKS: i32 = 1_000;

/// The limits Durable Objects set on their own SQLite connections.
const DURABLE_OBJECT_LIMITS: [(Limit, i32); 11] = [
    (Limit::SQLITE_LIMIT_LENGTH, 2_200_000),
    (Limit::SQLITE_LIMIT_SQL_LENGTH, 100_000),
    (Limit::SQLITE_LIMIT_COLUMN, 100),
    (Limit::SQLITE_LIMIT_EXPR_DEPTH, 100),
    (Limit::SQLITE_LIMIT_COMPOUND_SELECT, 5),
    (Limit::SQLITE_LIMIT_VDBE_OP, 25_000),
    (Limit::SQLITE_LIMIT_ATTACHED, 0),
    (Limit::SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 50),
    (Limit::SQLITE_LIMIT_VARIABLE_NUMBER, 100),
    (Limit::SQLITE_LIMIT_TRIGGER_DEPTH, 10),
    (Limit::SQLITE_LIMIT_WORKER_THREADS, 0),
];

pub(super) enum SqlError {
    Unchecked(String),
    Failed(String),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Script {
    Up,
    Down,
}

pub(super) struct ScriptError {
    pub migration: String,
    pub script: Script,
    pub error: SqlError,
}

#[derive(Default)]
pub(super) struct MigrationRun {
    pub reverted: Vec<String>,
    /// Reverted migrations whose `down` creates a table and drops it again.
    /// Durability's own do this to refuse a downgrade through a constraint on
    /// that table while certain rows are stored.
    pub reverts_that_test_rows: Vec<String>,
}

#[derive(Default)]
struct ScriptAccess {
    denied: Option<String>,
    created_tables: BTreeSet<String>,
    dropped_tables: BTreeSet<String>,
}

pub(super) struct TemporaryDatabase {
    connection: Connection,
    history: Vec<Migration>,
}

impl TemporaryDatabase {
    pub fn new() -> rusqlite::Result<Self> {
        let mut connection = Connection::open_in_memory()?;
        connection.execute_batch(
            "PRAGMA temp_store = MEMORY;
             PRAGMA max_page_count = 16384;
             PRAGMA hard_heap_limit = 268435456;",
        )?;
        connection.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
        for (limit, value) in DURABLE_OBJECT_LIMITS {
            connection.set_limit(limit, value)?;
        }

        let deadline = Instant::now() + EXECUTION_TIMEOUT;
        connection.progress_handler(
            INSTRUCTIONS_BETWEEN_TIMEOUT_CHECKS,
            Some(move || Instant::now() > deadline),
        )?;

        Ok(Self {
            connection,
            history: Vec::new(),
        })
    }

    pub fn unknown_to(&self, version: &SchemaVersion) -> Vec<&str> {
        self.history
            .iter()
            .filter(|row| !version.contains(&row.name))
            .map(|row| row.name.as_str())
            .collect()
    }

    /// Follows Durability's `migrate`: revert unknown migrations with their
    /// stored `down`, newest first, then apply missing ones in list order.
    pub fn migrate(&mut self, version: &SchemaVersion) -> Result<MigrationRun, ScriptError> {
        self.connection
            .execute_batch("BEGIN")
            .map_err(|error| script_error("BEGIN", Script::Up, error))?;

        let mut run = MigrationRun::default();
        let (known, unknown): (Vec<_>, Vec<_>) = std::mem::take(&mut self.history)
            .into_iter()
            .partition(|row| version.contains(&row.name));
        self.history = known;

        for migration in unknown.into_iter().rev() {
            let access = self.run_script(&migration, Script::Down)?;
            if !access.created_tables.is_disjoint(&access.dropped_tables) {
                run.reverts_that_test_rows.push(migration.name.clone());
            }
            run.reverted.push(migration.name);
        }

        for migration in &version.migrations {
            if let Some(applied) = self
                .history
                .iter_mut()
                .find(|row| row.name == migration.name)
            {
                applied.down.clone_from(&migration.down);
                continue;
            }
            self.run_script(migration, Script::Up)?;
            self.history.push(migration.clone());
        }

        let last = version.migrations.last();
        self.connection.execute_batch("COMMIT").map_err(|error| {
            script_error(
                last.map_or("COMMIT", |migration| &migration.name),
                Script::Up,
                error,
            )
        })?;
        Ok(run)
    }

    fn run_script(
        &mut self,
        migration: &Migration,
        script: Script,
    ) -> Result<ScriptAccess, ScriptError> {
        let sql = match script {
            Script::Up => &migration.up,
            Script::Down => &migration.down,
        };
        let access = Arc::new(Mutex::new(ScriptAccess::default()));
        let recorded = Arc::clone(&access);
        let execution = self
            .connection
            .authorizer(Some(move |context: AuthContext<'_>| {
                authorize(context.action, &mut recorded.lock().expect("not poisoned"))
            }))
            .and_then(|()| self.connection.execute_batch(sql));
        self.connection
            .authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
            .map_err(|error| script_error(&migration.name, script, error))?;

        let access = std::mem::take(&mut *access.lock().expect("not poisoned"));
        if let Some(denied) = access.denied {
            return Err(ScriptError {
                migration: migration.name.clone(),
                script,
                error: SqlError::Unchecked(format!("{denied} is not supported")),
            });
        }
        execution.map_err(|error| script_error(&migration.name, script, error))?;
        Ok(access)
    }

    /// One line per table, index, view and trigger, ignoring the differences
    /// that rebuilding a table leaves behind: whitespace, case, quotes and the
    /// order of its columns.
    pub fn schema(&self) -> rusqlite::Result<BTreeSet<String>> {
        self.connection
            .prepare(
                "SELECT type || ' ' || name, sql FROM sqlite_schema
                 WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
            )?
            .query_map([], |row| {
                let type_and_name: String = row.get(0)?;
                let sql: String = row.get(1)?;
                Ok(format!("{type_and_name}: {}", normalize_definition(&sql)))
            })?
            .collect()
    }
}

fn script_error(migration: &str, script: Script, error: rusqlite::Error) -> ScriptError {
    let message = match &error {
        rusqlite::Error::SqlInputError { msg, .. } => msg.clone(),
        other => other.to_string(),
    };
    let stopped = matches!(
        error.sqlite_error_code(),
        Some(
            ErrorCode::AuthorizationForStatementDenied
                | ErrorCode::OperationInterrupted
                | ErrorCode::OutOfMemory
                | ErrorCode::DiskFull
                | ErrorCode::TooBig
        )
    );
    let refers_outside_migrations = [
        "no such table",
        "no such function",
        "no such module",
        "no such collation",
    ]
    .iter()
    .any(|prefix| message.starts_with(prefix));

    ScriptError {
        migration: migration.to_string(),
        script,
        error: if stopped || refers_outside_migrations {
            SqlError::Unchecked(message)
        } else {
            SqlError::Failed(message)
        },
    }
}

fn authorize(action: AuthAction<'_>, access: &mut ScriptAccess) -> Authorization {
    let denied = match action {
        AuthAction::CreateTable { table_name } => {
            access.created_tables.insert(table_name.to_string());
            None
        }
        AuthAction::DropTable { table_name } => {
            access.dropped_tables.insert(table_name.to_string());
            None
        }
        AuthAction::AlterTable { .. }
        | AuthAction::CreateIndex { .. }
        | AuthAction::CreateTrigger { .. }
        | AuthAction::CreateView { .. }
        | AuthAction::Delete { .. }
        | AuthAction::DropIndex { .. }
        | AuthAction::DropTrigger { .. }
        | AuthAction::DropView { .. }
        | AuthAction::Insert { .. }
        | AuthAction::Read { .. }
        | AuthAction::Recursive
        | AuthAction::Reindex { .. }
        | AuthAction::Select
        | AuthAction::Update { .. }
        | AuthAction::Pragma {
            // SQLite itself runs quick_check when ADD COLUMN has a constraint.
            pragma_name: "defer_foreign_keys" | "quick_check",
            ..
        } => None,
        AuthAction::Function { function_name }
            if !function_name.eq_ignore_ascii_case("load_extension") =>
        {
            None
        }
        AuthAction::Function { function_name } => Some(format!("{function_name}()")),
        AuthAction::Pragma { pragma_name, .. } => Some(format!("PRAGMA {pragma_name}")),
        AuthAction::Attach { .. } | AuthAction::Detach { .. } => {
            Some("ATTACH or DETACH".to_string())
        }
        AuthAction::Transaction { .. } | AuthAction::Savepoint { .. } => {
            Some("a transaction statement".to_string())
        }
        AuthAction::CreateVtable { module_name, .. }
        | AuthAction::DropVtable { module_name, .. } => {
            Some(format!("virtual table module {module_name}"))
        }
        _ => Some("a statement other than a table, index, view, trigger or row change".to_string()),
    };

    let Some(denied) = denied else {
        return Authorization::Allow;
    };
    access.denied.get_or_insert(denied);
    Authorization::Deny
}

fn normalize_definition(sql: &str) -> String {
    let tokens = tokenize(sql);
    let is_table = tokens.first().is_some_and(|word| word == "create")
        && tokens.get(1).is_some_and(|word| word == "table");
    let columns = tokens.iter().position(|token| token == "(");
    let end = tokens.iter().rposition(|token| token == ")");
    let (true, Some(start), Some(end)) = (is_table, columns, end) else {
        return tokens.join(" ");
    };

    let mut depth = 0;
    let mut definitions = vec![Vec::new()];
    for token in &tokens[start + 1..end] {
        match token.as_str() {
            "(" => depth += 1,
            ")" => depth -= 1,
            "," if depth == 0 => {
                definitions.push(Vec::new());
                continue;
            }
            _ => {}
        }
        definitions
            .last_mut()
            .expect("starts with one definition")
            .push(token.as_str());
    }

    let mut definitions: Vec<_> = definitions.iter().map(|words| words.join(" ")).collect();
    definitions.sort();
    format!(
        "{} ( {} ) {}",
        tokens[..start].join(" "),
        definitions.join(" , "),
        tokens[end + 1..].join(" ")
    )
}

fn tokenize(sql: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut unread = sql.trim_start();

    while let Some(first) = unread.chars().next() {
        let split_at = |end: Option<usize>| {
            end.and_then(|end| unread.split_at_checked(end))
                .unwrap_or((unread, ""))
        };
        let (token, rest) = match first {
            '-' if unread.starts_with("--") => (None, split_at(unread.find('\n')).1),
            '/' if unread.starts_with("/*") => {
                let end = unread.find("*/").map(|start| start + "*/".len());
                (None, split_at(end).1)
            }
            '\'' => {
                let (literal, rest) = split_at(quoted_length(unread, first));
                (Some(literal.to_string()), rest)
            }
            '"' | '`' | '[' => {
                let close = if first == '[' { ']' } else { first };
                let (quoted, rest) = split_at(quoted_length(unread, close));
                let identifier = quoted.get(1..quoted.len() - 1).unwrap_or(quoted);
                (Some(identifier.to_lowercase()), rest)
            }
            _ => {
                let end = if is_word(first) {
                    unread.find(|c| !is_word(c))
                } else {
                    Some(first.len_utf8())
                };
                let (word, rest) = split_at(end);
                (Some(word.to_lowercase()), rest)
            }
        };
        tokens.extend(token);
        unread = rest.trim_start();
    }
    tokens
}

fn is_word(character: char) -> bool {
    character.is_alphanumeric() || character == '_' || character == '$'
}

/// Length of the quoted text at the start of `sql`, where a doubled quote does
/// not end it.
fn quoted_length(sql: &str, close: char) -> Option<usize> {
    let mut characters = sql.char_indices().skip(1).peekable();
    while let Some((index, character)) = characters.next() {
        if character != close {
            continue;
        }
        if characters.next_if(|(_, next)| *next == close).is_none() {
            return Some(index + close.len_utf8());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::tokenize;

    #[test]
    fn tokenize_ignores_formatting_but_keeps_text() {
        assert_eq!(
            tokenize("CREATE TABLE \"Jobs\" ( -- note\n [a]]b] TEXT /* x */ DEFAULT 'It''s')"),
            ["create", "table", "jobs", "(", "a]]b", "text", "default", "'It''s'", ")"]
        );
    }

    #[test]
    fn tokenize_accepts_unterminated_text() {
        for sql in ["\"", "'", "[", "`é", "\"é", "/*", "/* é", "--", "-- é"] {
            assert!(tokenize(sql).len() <= 1, "{sql}");
        }
    }
}
