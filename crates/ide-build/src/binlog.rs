//! Reader of MSBuild binary logs (`.binlog`): the build as a tree of
//! projects, their targets and tasks with durations, and the errors, warnings
//! and messages logged in each, for the binary log viewer.
//!
//! The format is MSBuild's own (`src/Build/Logging/BinaryLogger` in dotnet/msbuild):
//! a gzip stream of a 4-byte version, a 4-byte minimum reader version, then records
//! of a 7-bit encoded kind. Since version 18 every event record is preceded by its
//! length, so records this reader does not need are skipped whole. Strings and
//! name-value lists are deduplicated into their own records and referred to by index.
//!
//! The file is untrusted: a reference costs one byte and stands for a whole string,
//! so strings stay ranges of the decompressed bytes and everything kept is bounded.

use flate2::read::GzDecoder;
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant};

/// Oldest format with length-prefixed records (MSBuild 17.10).
const MIN_VERSION: i32 = 18;
/// Newest format this reader knows; a log that needs a newer reader is refused.
const KNOWN_VERSION: i32 = 26;
/// Longer strings are cut (whole item lists, response files).
const MESSAGE_CHARS: usize = 4_000;
/// A log that decompresses to more than this is refused.
const MAX_LOG_BYTES: u64 = 512 << 20;
/// Arguments of one message and global properties of one project that are looked at.
const MAX_ARGUMENTS: usize = 1_024;
const MAX_GLOBALS: usize = 4_096;

/// What is kept of a log: the result goes to the window as JSON.
#[derive(Clone, Copy)]
struct Limits {
    /// Bytes of text (see `weight`) plus nodes. An eighth is for errors alone, and messages other than
    /// errors and warnings get at most half.
    budget: usize,
    projects: usize,
    targets: usize,
    tasks: usize,
    errors: usize,
    warnings: usize,
    strings: usize,
    lists: usize,
    node_messages: usize,
    total_messages: usize,
    /// Time the records may take: a crafted log can keep the reader busy for minutes.
    time: Duration,
}

impl Limits {
    const DEFAULT: Limits = Limits {
        budget: 64 << 20,
        projects: 20_000,
        targets: 200_000,
        tasks: 500_000,
        errors: 5_000,
        warnings: 20_000,
        strings: 4_000_000,
        lists: 1_000_000,
        node_messages: 2_000,
        total_messages: 200_000,
        time: Duration::from_secs(30),
    };
}

#[cfg(test)]
thread_local! {
    /// Bytes copied out of the string table.
    static COPIED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum BinlogSeverity {
    Error,
    Warning,
    /// `MessageImportance.High` and critical messages.
    High,
    Normal,
    Low,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BinlogMessage {
    pub severity: BinlogSeverity,
    pub text: String,
    pub code: Option<String>,
    pub file: Option<String>,
    /// 1-based, 0 when unknown.
    pub line: u32,
    pub col: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BinlogTask {
    pub name: String,
    pub start_ms: u32,
    pub duration_ms: u32,
    pub succeeded: bool,
    pub command_line: Option<String>,
    pub messages: Vec<BinlogMessage>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum BinlogSkipReason {
    PreviouslySucceeded,
    PreviouslyFailed,
    OutputsUpToDate,
    ConditionFalse,
    Other,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BinlogSkip {
    pub reason: BinlogSkipReason,
    pub condition: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BinlogTarget {
    pub name: String,
    pub file: Option<String>,
    /// The target that made this one run (`DependsOnTargets`, `BeforeTargets`, …).
    pub parent: Option<String>,
    pub start_ms: u32,
    pub duration_ms: u32,
    pub succeeded: bool,
    /// Why it did not run; `None` when it ran.
    pub skipped: Option<BinlogSkip>,
    pub tasks: Vec<BinlogTask>,
    pub messages: Vec<BinlogMessage>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BinlogProject {
    /// MSBuild's project context id (unique in the build).
    pub id: i32,
    /// The project that built this one (`MSBuild` task, solution metaproject).
    pub parent: Option<i32>,
    pub file: String,
    /// `Fixture.Api.csproj`.
    pub name: String,
    pub target_framework: Option<String>,
    pub configuration: Option<String>,
    /// Targets requested (empty: default targets).
    pub entry_targets: String,
    pub start_ms: u32,
    pub duration_ms: u32,
    pub succeeded: bool,
    pub errors: u32,
    pub warnings: u32,
    pub targets: Vec<BinlogTarget>,
    pub messages: Vec<BinlogMessage>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Binlog {
    pub format_version: i32,
    pub succeeded: bool,
    pub cancelled: bool,
    pub duration_ms: u32,
    /// Projects in start order.
    pub projects: Vec<BinlogProject>,
    /// Errors and warnings of the whole build, in logged order.
    pub diagnostics: Vec<BinlogMessage>,
    /// Messages outside any project (evaluation, the build itself).
    pub messages: Vec<BinlogMessage>,
    /// Some messages or nodes were left out.
    pub truncated: bool,
    /// The log ends early: the build that wrote it was stopped.
    pub incomplete: bool,
    /// Records of an unknown kind, or that could not be read.
    pub skipped: u32,
    /// All errors and warnings of the build, kept or not.
    pub errors: u32,
    pub warnings: u32,
}

/// Reads the binary log at `path`.
pub fn read(path: &Path) -> IdeResult<Binlog> {
    read_limited(path, MAX_LOG_BYTES)
}

fn read_limited(path: &Path, limit: u64) -> IdeResult<Binlog> {
    let name = path.display().to_string();
    let open = |e: std::io::Error| {
        let message = format!("cannot open {name}: {e}");
        IdeError { message, ..IdeError::from(e) }
    };
    let mut file = std::fs::File::open(path).map_err(open)?;
    // The gzip trailer holds the decompressed size; a hint only, the limit still applies.
    let mut size = [0; 4];
    if file.seek(SeekFrom::End(-4)).is_ok() && file.read_exact(&mut size).is_err() {
        size = [0; 4];
    }
    file.rewind().map_err(open)?;
    read_from(std::io::BufReader::new(file), u32::from_le_bytes(size).into(), limit, &name)
}

fn limit_text(limit: u64) -> String {
    if limit >= 1 << 20 { format!("{} MiB", limit >> 20) } else { format!("{limit} bytes") }
}

/// Decompresses at most `limit` bytes of `input` and parses them; a cut stream keeps what came out.
fn read_from(input: impl Read, size_hint: u64, limit: u64, name: &str) -> IdeResult<Binlog> {
    const STEP: usize = 16 << 20;
    let memory = |_| IdeError::invalid(format!("not enough memory to open {name}"));
    let max = usize::try_from(limit.saturating_add(1)).unwrap_or(usize::MAX);
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(usize::try_from(size_hint).unwrap_or(max).min(max).min(4 * STEP)).map_err(memory)?;
    let mut decoder = GzDecoder::new(input);
    let mut chunk = vec![0; 64 << 10];
    let mut cut = false;
    loop {
        match decoder.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if n >= max - bytes.len() {
                    return Err(IdeError::invalid(format!(
                        "{name} is too large to open: more than {} once decompressed",
                        limit_text(limit)
                    )));
                }
                // Grown in steps: doubling would ask for up to three times the limit.
                if bytes.capacity() - bytes.len() < n {
                    bytes.try_reserve_exact(STEP.min(max - bytes.len()).max(n)).map_err(memory)?;
                }
                bytes.extend_from_slice(&chunk[..n]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                cut = true;
                break;
            }
            Err(e) => {
                let damaged = matches!(e.kind(), std::io::ErrorKind::InvalidInput | std::io::ErrorKind::InvalidData);
                let what = match damaged {
                    true if bytes.is_empty() => "is not a binary log",
                    true => "is damaged",
                    false => "cannot be read",
                };
                let message = format!("{name} {what}: {e}");
                return Err(IdeError { message, ..IdeError::from(e) });
            }
        }
    }
    parse_with(&bytes, &Limits::DEFAULT, cut).map_err(|e| {
        let message = format!("{name}: {}", e.message);
        IdeError { message, ..e }
    })
}

// ---------------------------------------------------------------- primitives

struct Cursor<'a> {
    b: &'a [u8],
    i: usize,
}

const ENDS_EARLY: &str = "the binary log ends unexpectedly";

fn eof() -> IdeError {
    IdeError::invalid(ENDS_EARLY)
}

fn stopped() -> IdeError {
    IdeError::invalid("the log is incomplete: the build that wrote it was stopped")
}

impl<'a> Cursor<'a> {
    fn new(b: &'a [u8]) -> Self {
        Cursor { b, i: 0 }
    }

    fn done(&self) -> bool {
        self.i >= self.b.len()
    }

    fn bytes(&mut self, n: usize) -> IdeResult<&'a [u8]> {
        let end = self.i.checked_add(n).filter(|e| *e <= self.b.len()).ok_or_else(eof)?;
        let s = &self.b[self.i..end];
        self.i = end;
        Ok(s)
    }

    fn u8(&mut self) -> IdeResult<u8> {
        Ok(self.bytes(1)?[0])
    }

    fn bool(&mut self) -> IdeResult<bool> {
        Ok(self.u8()? != 0)
    }

    fn i32_le(&mut self) -> IdeResult<i32> {
        Ok(i32::from_le_bytes(self.bytes(4)?.try_into().map_err(|_| eof())?))
    }

    fn i64_le(&mut self) -> IdeResult<i64> {
        Ok(i64::from_le_bytes(self.bytes(8)?.try_into().map_err(|_| eof())?))
    }

    /// .NET's `Read7BitEncodedInt`.
    fn int(&mut self) -> IdeResult<i32> {
        let mut value: u32 = 0;
        for shift in (0..35).step_by(7) {
            let b = self.u8()?;
            value |= u32::from(b & 0x7f) << shift;
            if b & 0x80 == 0 {
                return Ok(value as i32);
            }
        }
        Err(IdeError::invalid("bad 7-bit integer in the binary log"))
    }

    fn len(&mut self) -> IdeResult<usize> {
        usize::try_from(self.int()?).map_err(|_| IdeError::invalid("negative length in the binary log"))
    }

    /// `BinaryWriter.Write(string)` and length-prefixed blocks: 7-bit byte length, then bytes.
    fn block(&mut self) -> IdeResult<&'a [u8]> {
        let n = self.len()?;
        self.bytes(n)
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct Ctx {
    project: i32,
    target: i32,
    task: i32,
}

const INVALID_PROJECT: i32 = -2;

// Field flags (`BuildEventArgsFieldFlags`).
const F_CONTEXT: i32 = 1 << 0;
const F_HELP: i32 = 1 << 1;
const F_MESSAGE: i32 = 1 << 2;
const F_SENDER: i32 = 1 << 3;
const F_THREAD: i32 = 1 << 4;
const F_TIMESTAMP: i32 = 1 << 5;
const F_SUBCATEGORY: i32 = 1 << 6;
const F_CODE: i32 = 1 << 7;
const F_FILE: i32 = 1 << 8;
const F_PROJECT_FILE: i32 = 1 << 9;
const F_LINE: i32 = 1 << 10;
const F_COLUMN: i32 = 1 << 11;
const F_END_LINE: i32 = 1 << 12;
const F_END_COLUMN: i32 = 1 << 13;
const F_ARGUMENTS: i32 = 1 << 14;
const F_IMPORTANCE: i32 = 1 << 15;
const F_EXTENDED: i32 = 1 << 16;

/// Strings are table indices, resolved only for what is kept.
#[derive(Default)]
struct Fields {
    message: i32,
    ctx: Ctx,
    has_ctx: bool,
    timestamp: Option<i64>,
    code: i32,
    file: i32,
    line: i32,
    col: i32,
    arguments: Vec<i32>,
    importance: i32,
}

// Record kinds (`BinaryLogRecordKind`).
const K_END: i32 = 0;
const K_BUILD_STARTED: i32 = 1;
const K_BUILD_FINISHED: i32 = 2;
const K_PROJECT_STARTED: i32 = 3;
const K_PROJECT_FINISHED: i32 = 4;
const K_TARGET_STARTED: i32 = 5;
const K_TARGET_FINISHED: i32 = 6;
const K_TASK_STARTED: i32 = 7;
const K_TASK_FINISHED: i32 = 8;
const K_ERROR: i32 = 9;
const K_WARNING: i32 = 10;
const K_MESSAGE: i32 = 11;
const K_COMMAND_LINE: i32 = 12;
const K_CRITICAL: i32 = 13;
const K_IMPORT_ARCHIVE: i32 = 17;
const K_TARGET_SKIPPED: i32 = 18;
const K_NAME_VALUE_LIST: i32 = 23;
const K_STRING: i32 = 24;
const K_CHECK_MESSAGE: i32 = 28;
const K_CHECK_WARNING: i32 = 29;
const K_CHECK_ERROR: i32 = 30;
const K_BUILD_CANCELED: i32 = 34;
/// Kinds that carry nothing the viewer shows: evaluation, imports, property tracking,
/// task parameters, response files, assembly loads, submissions.
const K_IGNORED: [i32; 14] = [14, 15, 16, 19, 20, 21, 22, 25, 26, 27, 31, 32, 33, 35];

/// .NET ticks (100 ns) to whole milliseconds (negative spans are 0).
fn ms(ticks: i64) -> u32 {
    u32::try_from((ticks / 10_000).max(0)).unwrap_or(u32::MAX)
}

/// At most `max` characters of `bytes`, and whether some were left.
fn decode(bytes: &[u8], max: usize) -> (String, bool) {
    // A character takes at most four bytes, so the rest is never looked at.
    let head = &bytes[..bytes.len().min(max.saturating_mul(4))];
    #[cfg(test)]
    COPIED.set(COPIED.get() + head.len());
    let text = String::from_utf8_lossy(head);
    match text.char_indices().nth(max) {
        Some((end, _)) => (text[..end].to_owned(), true),
        None => (text.into_owned(), head.len() < bytes.len()),
    }
}

fn clip(bytes: &[u8]) -> String {
    let (mut text, cut) = decode(bytes, MESSAGE_CHARS);
    if cut {
        text.push('…');
    }
    text
}

/// `String.Format` of `{0}`, `{1:N0}`, `{2,-10}` with `{{` / `}}` escapes (formats are
/// ignored), stopping at `cap` characters.
fn format_message<'a>(template: &str, count: usize, arg: impl Fn(usize) -> Option<&'a [u8]>, cap: usize) -> String {
    let (template, mut cut) = decode(template.as_bytes(), cap.saturating_mul(4));
    let mut out = String::new();
    let mut length = 0;
    let mut chars = template.chars().peekable();
    let mut push = |out: &mut String, c: char| {
        let fits = length < cap;
        if fits {
            out.push(c);
            length += 1;
        }
        fits
    };
    'template: while let Some(c) = chars.next() {
        let literal = match c {
            _ if count == 0 => c,
            '{' | '}' if chars.peek() == Some(&c) => {
                chars.next();
                c
            }
            '{' => {
                let mut spec = String::new();
                for d in chars.by_ref() {
                    if d == '}' {
                        break;
                    }
                    spec.push(d);
                }
                let index = spec.split([',', ':']).next().and_then(|n| n.trim().parse::<usize>().ok());
                let (text, rest) = match index.filter(|i| *i < count).and_then(&arg) {
                    // One more than can fit, so that `push` sees that something was left.
                    Some(a) => decode(a, cap.saturating_add(1)),
                    None => (format!("{{{spec}}}"), false),
                };
                for d in text.chars() {
                    if !push(&mut out, d) {
                        cut = true;
                        break 'template;
                    }
                }
                cut |= rest;
                continue;
            }
            _ => c,
        };
        if !push(&mut out, literal) {
            cut = true;
            break;
        }
    }
    if cut {
        out.push('…');
    }
    out
}

fn file_name(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_owned()
}

fn skip_reason(reason: i32) -> BinlogSkipReason {
    match reason {
        1 => BinlogSkipReason::PreviouslySucceeded,
        2 => BinlogSkipReason::PreviouslyFailed,
        3 => BinlogSkipReason::OutputsUpToDate,
        4 => BinlogSkipReason::ConditionFalse,
        _ => BinlogSkipReason::Other,
    }
}

// ---------------------------------------------------------------- reader

/// The ids of a project that was kept; a restarted id replaces the whole entry.
struct ProjectState {
    at: usize,
    start: Option<i64>,
    targets: HashMap<i32, TargetState>,
}

struct TargetState {
    at: usize,
    start: Option<i64>,
    /// Task id to index in the target's tasks and start ticks.
    tasks: HashMap<i32, (usize, Option<i64>)>,
}

struct Reader<'a> {
    limits: Limits,
    budget: usize,
    message_budget: usize,
    error_budget: usize,
    kept_errors: usize,
    kept_warnings: usize,
    strings: Vec<&'a [u8]>,
    lists: Vec<&'a [u8]>,
    start: Option<i64>,
    end: Option<i64>,
    succeeded: bool,
    cancelled: bool,
    ids: HashMap<i32, ProjectState>,
    projects: Vec<BinlogProject>,
    target_count: usize,
    task_count: usize,
    diagnostics: Vec<BinlogMessage>,
    messages: Vec<BinlogMessage>,
    kept: usize,
    errors: u32,
    warnings: u32,
    skipped: u32,
    truncated: bool,
}

/// What `text` takes of the budget: its bytes, but six for a control character that JSON writes as `\u0001`.
fn weight(text: &str) -> usize {
    text.len() + 5 * text.bytes().filter(|b| matches!(b, 0..=7 | 11 | 14..=31)).count()
}

fn length(text: &Option<String>) -> usize {
    text.as_deref().map_or(0, weight)
}

fn span(start: Option<i64>, end: Option<i64>) -> u32 {
    match (start, end) {
        (Some(s), Some(e)) => ms(e.saturating_sub(s)),
        _ => 0,
    }
}

impl<'a> Reader<'a> {
    fn new(limits: Limits) -> Self {
        Reader {
            limits,
            budget: limits.budget - limits.budget / 8,
            message_budget: limits.budget / 2,
            error_budget: limits.budget / 8,
            kept_errors: 0,
            kept_warnings: 0,
            strings: Vec::new(),
            lists: Vec::new(),
            start: None,
            end: None,
            succeeded: false,
            cancelled: false,
            ids: HashMap::new(),
            projects: Vec::new(),
            target_count: 0,
            task_count: 0,
            diagnostics: Vec::new(),
            messages: Vec::new(),
            kept: 0,
            errors: 0,
            warnings: 0,
            skipped: 0,
            truncated: false,
        }
    }

    fn bytes_at(&self, index: i32) -> Option<&'a [u8]> {
        match index {
            0 => None,
            1 => Some(b""),
            i => self.strings.get(usize::try_from(i.checked_sub(10)?).ok()?).copied(),
        }
    }

    fn string_at(&self, index: i32) -> Option<String> {
        self.bytes_at(index).map(clip)
    }

    /// Room for one more node where `count` are kept.
    fn room(&mut self, count: usize, cap: usize) -> bool {
        let room = count < cap && self.budget > 0;
        self.truncated |= !room;
        room
    }

    /// Takes `bytes` of the budget; the first thing that does not fit closes it.
    fn charge(&mut self, bytes: usize) -> bool {
        let fits = bytes <= self.budget;
        self.budget = if fits { self.budget - bytes } else { 0 };
        self.truncated |= !fits;
        fits
    }

    /// The target framework and configuration among the global properties.
    fn globals(&self, index: i32) -> (Option<String>, Option<String>) {
        let list = index.checked_sub(10).and_then(|i| usize::try_from(i).ok()).and_then(|i| self.lists.get(i));
        let (mut framework, mut configuration) = (None, None);
        let Some(list) = list else {
            return (None, None);
        };
        let mut c = Cursor::new(list);
        let count = c.len().unwrap_or(0);
        for _ in 0..count.min(MAX_GLOBALS) {
            let (Ok(key), Ok(value)) = (c.int(), c.int()) else {
                break;
            };
            let key = self.bytes_at(key).unwrap_or_default();
            if key.eq_ignore_ascii_case(b"TargetFramework") {
                framework = Some(value);
            } else if key.eq_ignore_ascii_case(b"Configuration") {
                configuration = Some(value);
            }
        }
        let text = |v: Option<i32>| v.map(|v| self.string_at(v).unwrap_or_default());
        (text(framework), text(configuration))
    }

    fn context(&self, c: &mut Cursor) -> IdeResult<Ctx> {
        let _node = c.int()?;
        let project = c.int()?;
        let target = c.int()?;
        let task = c.int()?;
        let _submission = c.int()?;
        let _instance = c.int()?;
        let _evaluation = c.int()?;
        Ok(Ctx { project, target, task })
    }

    fn fields(&self, c: &mut Cursor) -> IdeResult<Fields> {
        let flags = c.int()?;
        // MSBuild leaves the importance out exactly when it is Low.
        let mut f = Fields { importance: 2, ..Fields::default() };
        if flags & F_MESSAGE != 0 {
            f.message = c.int()?;
        }
        if flags & F_CONTEXT != 0 {
            f.ctx = self.context(c)?;
            f.has_ctx = true;
        }
        if flags & F_THREAD != 0 {
            c.int()?;
        }
        if flags & F_HELP != 0 {
            c.int()?;
        }
        if flags & F_SENDER != 0 {
            c.int()?;
        }
        if flags & F_TIMESTAMP != 0 {
            f.timestamp = Some(c.i64_le()?);
            c.int()?; // DateTimeKind
        }
        if flags & F_EXTENDED != 0 {
            c.int()?; // type
            c.int()?; // metadata (name-value list)
            c.int()?; // data
        }
        if flags & F_SUBCATEGORY != 0 {
            c.int()?;
        }
        if flags & F_CODE != 0 {
            f.code = c.int()?;
        }
        if flags & F_FILE != 0 {
            f.file = c.int()?;
        }
        if flags & F_PROJECT_FILE != 0 {
            c.int()?;
        }
        if flags & F_LINE != 0 {
            f.line = c.int()?;
        }
        if flags & F_COLUMN != 0 {
            f.col = c.int()?;
        }
        if flags & F_END_LINE != 0 {
            c.int()?;
        }
        if flags & F_END_COLUMN != 0 {
            c.int()?;
        }
        if flags & F_ARGUMENTS != 0 {
            let n = c.len()?;
            for _ in 0..n {
                let argument = c.int()?;
                if f.arguments.len() < MAX_ARGUMENTS {
                    f.arguments.push(argument);
                }
            }
        }
        if flags & F_IMPORTANCE != 0 {
            f.importance = c.int()?;
        }
        Ok(f)
    }

    fn rel(&self, ticks: Option<i64>) -> u32 {
        span(self.start, ticks)
    }

    fn text(&self, f: &Fields) -> String {
        let template = self.bytes_at(f.message).unwrap_or_default();
        if f.arguments.is_empty() {
            return clip(template);
        }
        let (template, cut) = decode(template, MESSAGE_CHARS * 4);
        let argument = |i: usize| f.arguments.get(i).map(|a| self.bytes_at(*a).unwrap_or_default());
        let mut text = format_message(&template, f.arguments.len(), argument, MESSAGE_CHARS);
        if cut && !text.ends_with('…') {
            text.push('…');
        }
        text
    }

    fn message(&self, severity: BinlogSeverity, f: &Fields, code: i32, file: i32, at: (i32, i32)) -> BinlogMessage {
        BinlogMessage {
            severity,
            text: self.text(f),
            code: self.string_at(code),
            file: self.string_at(file),
            line: at.0.max(0) as u32,
            col: at.1.max(0) as u32,
        }
    }

    fn cost(m: &BinlogMessage) -> usize {
        size_of::<BinlogMessage>() + weight(&m.text) + length(&m.code) + length(&m.file)
    }

    /// The messages of the task, target or project of `ctx`, else of the build.
    fn messages_at(&mut self, ctx: Option<Ctx>) -> &mut Vec<BinlogMessage> {
        let Some(ctx) = ctx else {
            return &mut self.messages;
        };
        let Some(state) = self.ids.get(&ctx.project) else {
            return &mut self.messages;
        };
        let Some(project) = self.projects.get_mut(state.at) else {
            return &mut self.messages;
        };
        let Some(target_state) = state.targets.get(&ctx.target) else {
            return &mut project.messages;
        };
        let Some(target) = project.targets.get_mut(target_state.at) else {
            return &mut project.messages;
        };
        match target_state.tasks.get(&ctx.task).and_then(|&(at, _)| target.tasks.get_mut(at)) {
            Some(task) => &mut task.messages,
            None => &mut target.messages,
        }
    }

    fn add_message(&mut self, severity: BinlogSeverity, f: &Fields) {
        let ctx = f.has_ctx.then_some(f.ctx);
        let cap = self.limits.node_messages;
        let closed = self.kept >= self.limits.total_messages || self.message_budget == 0 || self.budget == 0;
        if closed || self.messages_at(ctx).len() >= cap {
            self.truncated = true;
            return;
        }
        let m = self.message(severity, f, f.code, f.file, (f.line, f.col));
        let cost = Self::cost(&m);
        if cost > self.message_budget {
            self.message_budget = 0;
            self.truncated = true;
        } else if self.charge(cost) {
            self.message_budget -= cost;
            self.kept += 1;
            self.messages_at(ctx).push(m);
        }
    }

    /// Errors and warnings: always counted, kept up to their own cap.
    fn add_diagnostic(&mut self, severity: BinlogSeverity, f: &Fields, code: i32, file: i32, at: (i32, i32)) {
        let ctx = f.has_ctx.then_some(f.ctx);
        let error = severity == BinlogSeverity::Error;
        let count = |n: &mut u32| *n = n.saturating_add(1);
        count(if error { &mut self.errors } else { &mut self.warnings });
        if let Some(p) = ctx.and_then(|c| self.ids.get(&c.project)).and_then(|s| self.projects.get_mut(s.at)) {
            count(if error { &mut p.errors } else { &mut p.warnings });
        }
        let (kept, cap, reserve) = if error {
            (self.kept_errors, self.limits.errors, self.error_budget)
        } else {
            (self.kept_warnings, self.limits.warnings, 0)
        };
        if kept >= cap || (self.budget == 0 && reserve == 0) {
            self.truncated = true;
            return;
        }
        let m = self.message(severity, f, code, file, at);
        // Kept twice: in the list of the build and under its node.
        let cost = 2 * Self::cost(&m);
        let fits = if error && cost <= self.error_budget {
            self.error_budget -= cost;
            true
        } else {
            let fits = self.charge(cost);
            if error && !fits {
                self.error_budget = 0;
            }
            fits
        };
        if fits {
            *if error { &mut self.kept_errors } else { &mut self.kept_warnings } += 1;
            self.diagnostics.push(m.clone());
            self.messages_at(ctx).push(m);
        }
    }

    fn add_target(&mut self, ctx: Ctx, target: BinlogTarget) -> Option<usize> {
        let project = self.ids.get(&ctx.project)?.at;
        if !self.room(self.target_count, self.limits.targets) {
            return None;
        }
        let skip = target.skipped.as_ref().map_or(0, |s| length(&s.condition));
        let strings = weight(&target.name) + length(&target.file) + length(&target.parent) + skip;
        if !self.charge(size_of::<BinlogTarget>() + strings) {
            return None;
        }
        let targets = &mut self.projects.get_mut(project)?.targets;
        targets.push(target);
        self.target_count += 1;
        Some(targets.len() - 1)
    }

    fn target_state(&mut self, ctx: Ctx) -> Option<&mut TargetState> {
        self.ids.get_mut(&ctx.project)?.targets.get_mut(&ctx.target)
    }

    fn task_mut(&mut self, ctx: Ctx) -> Option<(&mut BinlogTask, Option<i64>)> {
        let project = self.ids.get(&ctx.project)?;
        let target = project.targets.get(&ctx.target)?;
        let &(at, start) = target.tasks.get(&ctx.task)?;
        let task = self.projects.get_mut(project.at)?.targets.get_mut(target.at)?.tasks.get_mut(at)?;
        Some((task, start))
    }

    fn record(&mut self, kind: i32, c: &mut Cursor) -> IdeResult<()> {
        match kind {
            K_BUILD_STARTED => {
                let f = self.fields(c)?;
                self.start = f.timestamp;
            }
            K_BUILD_FINISHED => {
                let f = self.fields(c)?;
                self.succeeded = c.bool()?;
                self.end = f.timestamp;
            }
            K_BUILD_CANCELED => {
                let f = self.fields(c)?;
                self.cancelled = true;
                self.end = self.end.or(f.timestamp);
            }
            K_PROJECT_STARTED => {
                let f = self.fields(c)?;
                let parent = if c.bool()? { Some(self.context(c)?.project) } else { None };
                let file = c.int()?;
                let _project_id = c.int()?;
                let entry_targets = c.int()?;
                let _tools_version = c.int()?;
                let globals = c.int()?;
                let id = f.ctx.project;
                self.ids.remove(&id);
                if !self.room(self.projects.len(), self.limits.projects) {
                    return Ok(());
                }
                let file = self.string_at(file).unwrap_or_default();
                let (target_framework, configuration) = self.globals(globals);
                let project = BinlogProject {
                    id,
                    parent: parent.filter(|p| *p != INVALID_PROJECT),
                    name: file_name(&file),
                    file,
                    target_framework,
                    configuration,
                    entry_targets: self.string_at(entry_targets).unwrap_or_default(),
                    start_ms: self.rel(f.timestamp),
                    duration_ms: 0,
                    succeeded: false,
                    errors: 0,
                    warnings: 0,
                    targets: Vec::new(),
                    messages: Vec::new(),
                };
                let strings = weight(&project.name)
                    + weight(&project.file)
                    + weight(&project.entry_targets)
                    + length(&project.target_framework)
                    + length(&project.configuration);
                if self.charge(size_of::<BinlogProject>() + strings) {
                    let state = ProjectState { at: self.projects.len(), start: f.timestamp, targets: HashMap::new() };
                    self.ids.insert(id, state);
                    self.projects.push(project);
                }
            }
            K_PROJECT_FINISHED => {
                let f = self.fields(c)?;
                let _file = c.int()?;
                let succeeded = c.bool()?;
                if let Some(state) = self.ids.get(&f.ctx.project)
                    && let Some(project) = self.projects.get_mut(state.at)
                {
                    project.succeeded = succeeded;
                    project.duration_ms = span(state.start, f.timestamp);
                }
            }
            K_TARGET_STARTED => {
                let f = self.fields(c)?;
                let name = c.int()?;
                let _project_file = c.int()?;
                let file = c.int()?;
                let parent = c.int()?;
                let Some(project) = self.ids.get_mut(&f.ctx.project) else {
                    return Ok(());
                };
                project.targets.remove(&f.ctx.target);
                if !self.room(self.target_count, self.limits.targets) {
                    return Ok(());
                }
                let target = BinlogTarget {
                    name: self.string_at(name).unwrap_or_default(),
                    file: self.string_at(file),
                    parent: self.string_at(parent).filter(|p| !p.is_empty()),
                    start_ms: self.rel(f.timestamp),
                    duration_ms: 0,
                    succeeded: false,
                    skipped: None,
                    tasks: Vec::new(),
                    messages: Vec::new(),
                };
                if let Some(at) = self.add_target(f.ctx, target)
                    && let Some(project) = self.ids.get_mut(&f.ctx.project)
                {
                    let state = TargetState { at, start: f.timestamp, tasks: HashMap::new() };
                    project.targets.insert(f.ctx.target, state);
                }
            }
            K_TARGET_FINISHED => {
                let f = self.fields(c)?;
                let succeeded = c.bool()?;
                if let Some(project) = self.ids.get(&f.ctx.project)
                    && let Some(state) = project.targets.get(&f.ctx.target)
                    && let Some(p) = self.projects.get_mut(project.at)
                    && let Some(target) = p.targets.get_mut(state.at)
                {
                    target.succeeded = succeeded;
                    target.duration_ms = span(state.start, f.timestamp);
                }
            }
            K_TARGET_SKIPPED => {
                let f = self.fields(c)?;
                let file = c.int()?;
                let name = c.int()?;
                let parent = c.int()?;
                let condition = c.int()?;
                let _evaluated = c.int()?;
                let _originally_succeeded = c.bool()?;
                let _build_reason = c.int()?;
                let reason = skip_reason(c.int()?);
                if !self.ids.contains_key(&f.ctx.project) || !self.room(self.target_count, self.limits.targets) {
                    return Ok(());
                }
                let target = BinlogTarget {
                    name: self.string_at(name).unwrap_or_default(),
                    file: self.string_at(file),
                    parent: self.string_at(parent).filter(|p| !p.is_empty()),
                    start_ms: self.rel(f.timestamp),
                    duration_ms: 0,
                    succeeded: true,
                    skipped: Some(BinlogSkip { reason, condition: self.string_at(condition) }),
                    tasks: Vec::new(),
                    messages: Vec::new(),
                };
                self.add_target(f.ctx, target);
            }
            K_TASK_STARTED => {
                let f = self.fields(c)?;
                let name = c.int()?;
                let Some(state) = self.target_state(f.ctx) else {
                    return Ok(());
                };
                state.tasks.remove(&f.ctx.task);
                if !self.room(self.task_count, self.limits.tasks) {
                    return Ok(());
                }
                let task = BinlogTask {
                    name: self.string_at(name).unwrap_or_default(),
                    start_ms: self.rel(f.timestamp),
                    duration_ms: 0,
                    succeeded: false,
                    command_line: None,
                    messages: Vec::new(),
                };
                if !self.charge(size_of::<BinlogTask>() + weight(&task.name)) {
                    return Ok(());
                }
                let Some(project) = self.ids.get_mut(&f.ctx.project) else {
                    return Ok(());
                };
                if let Some(state) = project.targets.get_mut(&f.ctx.target)
                    && let Some(p) = self.projects.get_mut(project.at)
                    && let Some(target) = p.targets.get_mut(state.at)
                {
                    state.tasks.insert(f.ctx.task, (target.tasks.len(), f.timestamp));
                    target.tasks.push(task);
                    self.task_count += 1;
                }
            }
            K_TASK_FINISHED => {
                let f = self.fields(c)?;
                let succeeded = c.bool()?;
                if let Some((task, start)) = self.task_mut(f.ctx) {
                    task.succeeded = succeeded;
                    task.duration_ms = span(start, f.timestamp);
                }
            }
            K_COMMAND_LINE => {
                let f = self.fields(c)?;
                let command = c.int()?;
                self.truncated |= self.budget == 0;
                if self.budget > 0 && self.task_mut(f.ctx).is_some() {
                    let command = self.string_at(command);
                    if self.charge(length(&command))
                        && let Some((task, _)) = self.task_mut(f.ctx)
                    {
                        task.command_line = command;
                    }
                }
            }
            K_ERROR | K_WARNING | K_CHECK_ERROR | K_CHECK_WARNING => {
                let f = self.fields(c)?;
                // The diagnostic fields again, explicitly (subcategory, code, file, project file, positions).
                let _subcategory = c.int()?;
                let code = c.int()?;
                let file = c.int()?;
                let _project_file = c.int()?;
                let at = (c.int()?, c.int()?);
                let severity = if matches!(kind, K_ERROR | K_CHECK_ERROR) {
                    BinlogSeverity::Error
                } else {
                    BinlogSeverity::Warning
                };
                let code = if self.bytes_at(code).is_some() { code } else { f.code };
                let file = if self.bytes_at(file).is_some() { file } else { f.file };
                self.add_diagnostic(severity, &f, code, file, at);
            }
            K_MESSAGE | K_CRITICAL | K_CHECK_MESSAGE => {
                let f = self.fields(c)?;
                let severity = match (kind, f.importance) {
                    (K_CRITICAL, _) | (_, 0) => BinlogSeverity::High,
                    (_, 1) => BinlogSeverity::Normal,
                    _ => BinlogSeverity::Low,
                };
                self.add_message(severity, &f);
            }
            k if K_IGNORED.contains(&k) => {}
            _ => self.skipped = self.skipped.saturating_add(1),
        }
        Ok(())
    }
}

/// Parses the decompressed bytes of a binary log.
pub fn parse(bytes: &[u8]) -> IdeResult<Binlog> {
    parse_with(bytes, &Limits::DEFAULT, false)
}

/// `cut`: the compressed stream ended early.
fn parse_with(bytes: &[u8], limits: &Limits, cut: bool) -> IdeResult<Binlog> {
    let mut c = Cursor::new(bytes);
    let version = c.i32_le().map_err(|_| stopped())?;
    if !(1..=1_000).contains(&version) {
        return Err(IdeError::invalid("not an MSBuild binary log"));
    }
    if version < MIN_VERSION {
        return Err(IdeError::invalid(format!(
            "binary log format {version} is too old (made by MSBuild before 17.10); rebuild with a newer .NET SDK"
        )));
    }
    if c.i32_le().map_err(|_| stopped())? > KNOWN_VERSION {
        return Err(IdeError::invalid("the binary log was made by a newer MSBuild than this viewer supports"));
    }
    let mut r = Reader::new(*limits);
    let mut ended = false;
    let mut events = false;
    let started = Instant::now();
    while !c.done() {
        if started.elapsed() > limits.time {
            return Err(IdeError::invalid(format!(
                "reading the binary log takes more than {} seconds",
                limits.time.as_secs()
            )));
        }
        // The next record's kind and content; strings and records have the same framing.
        let frame = c.int().and_then(|kind| Ok((kind, if kind == K_END { &[][..] } else { c.block()? })));
        let (kind, body) = match frame {
            Ok(frame) => frame,
            Err(e) if e.message == ENDS_EARLY => break,
            Err(e) => return Err(e),
        };
        match kind {
            K_END => {
                ended = true;
                break;
            }
            K_STRING if r.strings.len() < limits.strings => r.strings.push(body),
            K_NAME_VALUE_LIST if r.lists.len() < limits.lists => r.lists.push(body),
            K_STRING | K_NAME_VALUE_LIST => r.truncated = true,
            K_IMPORT_ARCHIVE => {}
            _ => {
                events = true;
                // A record this reader misreads is counted, not fatal: its length is known.
                if let Err(e) = r.record(kind, &mut Cursor::new(body)) {
                    r.skipped = r.skipped.saturating_add(1);
                    tracing::debug!("binlog: record kind {kind} skipped: {}", e.message);
                }
            }
        }
    }
    let incomplete = cut || !ended;
    if incomplete && !events {
        return Err(stopped());
    }
    let duration_ms = match (r.start, r.end) {
        (Some(_), Some(_)) => span(r.start, r.end),
        _ => r.projects.iter().map(|p| p.start_ms.saturating_add(p.duration_ms)).max().unwrap_or(0),
    };
    Ok(Binlog {
        format_version: version,
        succeeded: r.succeeded,
        cancelled: r.cancelled,
        duration_ms,
        projects: r.projects,
        diagnostics: r.diagnostics,
        messages: r.messages,
        truncated: r.truncated,
        incomplete,
        skipped: r.skipped,
        errors: r.errors,
        warnings: r.warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::error::ErrorKind;
    use std::path::PathBuf;

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/binlog").join(name)
    }

    fn unzipped(name: &str) -> Vec<u8> {
        let mut bytes = Vec::new();
        GzDecoder::new(std::fs::File::open(fixture(name)).unwrap()).read_to_end(&mut bytes).unwrap();
        bytes
    }

    fn put(out: &mut Vec<u8>, value: i32) {
        let mut v = value as u32;
        while v >= 0x80 {
            out.push(v as u8 | 0x80);
            v >>= 7;
        }
        out.push(v as u8);
    }

    /// A decompressed log built record by record.
    struct Log {
        bytes: Vec<u8>,
        strings: i32,
        lists: i32,
    }

    impl Log {
        fn new() -> Self {
            Self::versions(26, 18)
        }

        fn versions(version: i32, minimum: i32) -> Self {
            let bytes = [version.to_le_bytes(), minimum.to_le_bytes()].concat();
            Log { bytes, strings: 0, lists: 0 }
        }

        fn string(&mut self, s: &str) -> i32 {
            put(&mut self.bytes, K_STRING);
            put(&mut self.bytes, s.len() as i32);
            self.bytes.extend_from_slice(s.as_bytes());
            self.strings += 1;
            9 + self.strings
        }

        fn raw(&mut self, kind: i32, body: &[u8]) {
            put(&mut self.bytes, kind);
            put(&mut self.bytes, body.len() as i32);
            self.bytes.extend_from_slice(body);
        }

        /// A record made of 7-bit integers only (a bool is 0 or 1).
        fn record(&mut self, kind: i32, ints: &[i32]) {
            let mut body = Vec::new();
            ints.iter().for_each(|v| put(&mut body, *v));
            self.raw(kind, &body);
        }

        fn list(&mut self, pairs: &[(i32, i32)]) -> i32 {
            let mut ints = vec![pairs.len() as i32];
            pairs.iter().for_each(|(k, v)| ints.extend([*k, *v]));
            self.record(K_NAME_VALUE_LIST, &ints);
            self.lists += 1;
            9 + self.lists
        }

        fn project(&mut self, project: i32, file: i32, globals: i32) {
            self.record(K_PROJECT_STARTED, &[F_CONTEXT, 1, project, 0, 0, 0, 0, 0, 0, file, 0, 1, 1, globals]);
        }

        fn target(&mut self, project: i32, target: i32, name: i32) {
            self.record(K_TARGET_STARTED, &[F_CONTEXT, 1, project, target, 0, 0, 0, 0, name, 0, 0, 0]);
        }

        fn task(&mut self, project: i32, target: i32, task: i32, name: i32) {
            self.record(K_TASK_STARTED, &[F_CONTEXT, 1, project, target, task, 0, 0, 0, name]);
        }

        fn finished(&mut self, kind: i32, project: i32, target: i32, task: i32) {
            self.record(kind, &[F_CONTEXT, 1, project, target, task, 0, 0, 0, 1]);
        }

        /// A message of normal importance in `(project, target, task)`.
        fn message(&mut self, text: i32, at: (i32, i32, i32)) {
            let flags = F_MESSAGE | F_CONTEXT | F_IMPORTANCE;
            self.record(K_MESSAGE, &[flags, text, 1, at.0, at.1, at.2, 0, 0, 0, 1]);
        }

        fn diagnostic(&mut self, kind: i32, text: i32, at: (i32, i32, i32)) {
            let flags = F_MESSAGE | F_CONTEXT;
            self.record(kind, &[flags, text, 1, at.0, at.1, at.2, 0, 0, 0, 0, 0, 0, 0, 3, 7]);
        }

        fn end(mut self) -> Vec<u8> {
            self.bytes.push(0);
            self.bytes
        }
    }

    fn limited(bytes: &[u8], limits: Limits) -> Binlog {
        parse_with(bytes, &limits, false).unwrap()
    }

    fn copied(f: impl FnOnce()) -> usize {
        COPIED.set(0);
        f();
        COPIED.get()
    }

    fn all_messages(log: &Binlog) -> impl Iterator<Item = &BinlogMessage> {
        let targets = || log.projects.iter().flat_map(|p| &p.targets);
        log.messages
            .iter()
            .chain(log.projects.iter().flat_map(|p| &p.messages))
            .chain(targets().flat_map(|t| &t.messages))
            .chain(targets().flat_map(|t| &t.tasks).flat_map(|k| &k.messages))
    }

    #[test]
    fn formats_messages_like_string_format() {
        let args = ["a", "b"];
        let format = |t: &str| format_message(t, args.len(), |i| args.get(i).map(|a| a.as_bytes()), 100);
        assert_eq!(format("{0} -> {1}"), "a -> b");
        assert_eq!(format("{1:N0} {{x}} {0,-5}"), "b {x} a");
        assert_eq!(format("{5}"), "{5}");
        assert_eq!(format_message("{0}", 0, |_| None, 100), "{0}");
        assert_eq!(format_message("{0}{0}{0}", 1, |_| Some(b"ab"), 3), "aba…");
    }

    #[test]
    fn reads_seven_bit_integers() {
        let mut c = Cursor::new(&[0x7f, 0x80, 0x01, 0xfe, 0xff, 0xff, 0xff, 0x0f]);
        assert_eq!(c.int().unwrap(), 127);
        assert_eq!(c.int().unwrap(), 128);
        assert_eq!(c.int().unwrap(), -2);
    }

    #[test]
    fn rejects_old_and_broken_logs() {
        assert!(parse(&[]).is_err());
        let err = parse(&Log::versions(17, 17).end()).unwrap_err();
        assert!(err.message.contains("too old") && err.message.contains("17.10"), "{}", err.message);
        let err = parse(&Log::versions(29, 29).end()).unwrap_err();
        assert!(err.message.contains("newer MSBuild"), "{}", err.message);
        let err = read_from(&b"not gzip at all"[..], 0, 100, "x").unwrap_err();
        assert!(err.message.contains("not a binary log"), "{}", err.message);
    }

    #[test]
    fn a_newer_format_counts_the_records_it_skips() {
        let mut log = Log::versions(28, 18);
        log.record(39, &[0]);
        log.record(36, &[0]);
        log.record(K_WARNING, &[F_MESSAGE]); // cut inside its body
        log.record(14, &[0]); // evaluation: left out on purpose
        let log = parse(&log.end()).unwrap();
        assert_eq!((log.skipped, log.incomplete), (3, false));
    }

    fn error_texts(log: &Binlog) -> Vec<&str> {
        let errors = log.diagnostics.iter().filter(|m| m.severity == BinlogSeverity::Error);
        errors.map(|m| m.text.as_str()).collect()
    }

    #[test]
    fn warnings_do_not_crowd_out_an_error() {
        let mut log = Log::new();
        let (warning, error) = (log.string("careful"), log.string("broken"));
        for _ in 0..20_000 {
            log.diagnostic(K_WARNING, warning, (-2, -1, -1));
        }
        log.diagnostic(K_ERROR, error, (-2, -1, -1));
        let log = parse(&log.end()).unwrap();
        assert_eq!(error_texts(&log), ["broken"]);
    }

    #[test]
    fn nodes_do_not_crowd_out_an_error() {
        let mut log = Log::new();
        let (name, error) = (log.string(&"a".repeat(1_000)), log.string("broken"));
        log.project(1, 0, 0);
        (0..100).for_each(|i| log.target(1, i, name));
        log.diagnostic(K_ERROR, error, (1, 99, -1));
        let log = limited(&log.end(), Limits { budget: 20_000, ..Limits::DEFAULT });
        assert!(log.truncated && log.projects[0].targets.len() < 100);
        assert_eq!(error_texts(&log), ["broken"]);
    }

    #[test]
    fn build_check_records_are_messages_warnings_and_errors() {
        let mut log = Log::new();
        let (text, code, file) = (log.string("broken"), log.string("BC0101"), log.string("a.csproj"));
        log.record(28, &[F_MESSAGE, text]);
        log.record(29, &[F_MESSAGE, text, 0, code, file, 0, 3, 7]);
        log.record(30, &[F_MESSAGE, text, 0, code, file, 0, 3, 7]);
        log.record(31, &[0]);
        log.record(32, &[0]);
        let log = parse(&log.end()).unwrap();
        assert_eq!((log.messages.len(), log.warnings, log.errors, log.skipped), (3, 1, 1, 0));
        for m in &log.diagnostics {
            assert_eq!((m.code.as_deref(), m.file.as_deref()), (Some("BC0101"), Some("a.csproj")));
            assert_eq!((m.line, m.col), (3, 7));
        }
        assert_eq!(error_texts(&log), ["broken"]);
    }

    #[test]
    fn a_gzip_file_that_is_no_build_log_says_so_and_names_it() {
        use std::io::Write;
        let gzip = |bytes: &[u8]| {
            let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            encoder.write_all(bytes).unwrap();
            encoder.finish().unwrap()
        };
        let read = |bytes: &[u8]| read_from(&gzip(bytes)[..], 0, MAX_LOG_BYTES, "x.binlog").unwrap_err().message;
        for bytes in [&b"just a text file"[..], &[0; 16]] {
            assert_eq!(read(bytes), "x.binlog: not an MSBuild binary log");
        }
        assert!(read(&Log::versions(29, 29).end()).starts_with("x.binlog: the binary log was made by a newer"));
        assert!(read(&[]).starts_with("x.binlog: the log is incomplete"));
    }

    #[test]
    fn reads_a_real_log() {
        let log = read(&fixture("small.binlog")).unwrap();
        assert!(log.succeeded && !log.truncated && !log.incomplete);
        assert_eq!(log.skipped, 0);
        assert!(log.projects.iter().any(|p| p.targets.iter().any(|t| t.name == "CoreCompile")));
        assert!(all_messages(&log).any(|m| m.severity == BinlogSeverity::Low));
        let targets: Vec<_> = log.projects.iter().flat_map(|p| &p.targets).collect();
        let tasks: Vec<_> = targets.iter().flat_map(|t| &t.tasks).collect();
        let skipped = targets.iter().filter(|t| t.skipped.is_some()).count();
        assert_eq!((log.projects.len(), targets.len(), skipped, tasks.len()), (7, 252, 69, 128));
        assert_eq!((all_messages(&log).count(), log.diagnostics.len()), (1_091, 0));
        assert_eq!(tasks.iter().filter(|t| t.command_line.is_some()).count(), 1);
        assert!(log.projects.iter().all(|p| p.succeeded) && targets.iter().all(|t| t.succeeded));
        assert!(tasks.iter().all(|t| t.succeeded));
    }

    #[test]
    fn importance_left_out_means_low() {
        let mut log = Log::new();
        log.record(K_MESSAGE, &[0]);
        for importance in [0, 1] {
            log.record(K_MESSAGE, &[F_IMPORTANCE, importance]);
        }
        let severities: Vec<_> = parse(&log.end()).unwrap().messages.iter().map(|m| m.severity).collect();
        assert_eq!(severities, [BinlogSeverity::Low, BinlogSeverity::High, BinlogSeverity::Normal]);
    }

    #[test]
    fn reads_errors_and_warnings_of_format_18() {
        let mut log = Log::versions(18, 18);
        let (file, text) = (log.string("C:\\a\\b.csproj"), log.string("boom"));
        log.project(1, file, 0);
        log.diagnostic(K_ERROR, text, (1, -1, -1));
        log.diagnostic(K_WARNING, text, (1, -1, -1));
        let log = parse(&log.end()).unwrap();
        let severities: Vec<_> = log.diagnostics.iter().map(|m| m.severity).collect();
        assert_eq!(severities, [BinlogSeverity::Error, BinlogSeverity::Warning]);
        assert_eq!((log.diagnostics[0].line, log.diagnostics[0].col, log.errors, log.warnings), (3, 7, 1, 1));
        assert_eq!((log.projects[0].name.as_str(), log.projects[0].errors), ("b.csproj", 1));
        assert_eq!(log.projects[0].messages.len(), 2);
    }

    #[test]
    fn skipped_targets_carry_a_reason_and_the_condition() {
        let mut log = Log::new();
        let condition = log.string("'$(A)' == ''");
        log.project(1, 0, 0);
        log.record(K_TARGET_SKIPPED, &[F_CONTEXT, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, condition, 0, 0, 0, 4]);
        let log = parse(&log.end()).unwrap();
        let skip = log.projects[0].targets[0].skipped.as_ref().unwrap();
        assert_eq!(skip.reason, BinlogSkipReason::ConditionFalse);
        assert_eq!(skip.condition.as_deref(), Some("'$(A)' == ''"));
    }

    #[test]
    fn a_finish_without_a_start_time_has_no_duration() {
        let mut log = Log::new();
        log.project(1, 0, 0);
        log.target(1, 1, 0);
        log.task(1, 1, 1, 0);
        for (kind, task) in [(K_TASK_FINISHED, 1), (K_TARGET_FINISHED, 0)] {
            let mut body = Vec::new();
            for v in [F_CONTEXT | F_TIMESTAMP, 1, 1, 1, task, 0, 0, 0] {
                put(&mut body, v);
            }
            body.extend(638_000_000_000_000_000i64.to_le_bytes());
            body.extend([0, 1]);
            log.raw(kind, &body);
        }
        let log = parse(&log.end()).unwrap();
        let target = &log.projects[0].targets[0];
        assert_eq!((target.duration_ms, target.tasks[0].duration_ms), (0, 0));
        assert!(target.succeeded && target.tasks[0].succeeded);
    }

    #[test]
    fn a_restarted_project_id_forgets_its_targets() {
        let bytes = [
            0x1a, 0, 0, 0, 0x12, 0, 0, 0, //
            0x03, 0x0e, 1, 0, 1, 5, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0, //
            0x05, 0x0c, 1, 0, 1, 5, 0, 0, 0, 0, 1, 1, 1, 1, //
            0x03, 0x0e, 1, 0, 1, 5, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0, //
            0x06, 0x09, 1, 0, 1, 5, 0, 0, 0, 0, 1,
        ];
        let log = parse(&bytes).unwrap();
        assert!(log.incomplete);
        assert_eq!((log.projects.len(), log.projects[1].targets.len(), log.skipped), (2, 0, 0));
    }

    #[test]
    fn a_restarted_target_id_forgets_its_tasks() {
        let mut log = Log::new();
        let text = log.string("here");
        log.project(1, 0, 0);
        log.target(1, 1, 0);
        log.task(1, 1, 1, 0);
        log.project(2, 0, 0);
        log.target(1, 1, 0);
        log.message(text, (1, 1, 1));
        log.finished(K_TASK_FINISHED, 1, 1, 1);
        log.record(K_COMMAND_LINE, &[F_CONTEXT, 1, 1, 1, 1, 0, 0, 0, text]);
        let log = parse(&log.end()).unwrap();
        let targets = &log.projects[0].targets;
        assert_eq!((targets[1].messages.len(), targets[0].tasks[0].messages.len()), (1, 0));
        assert!(!targets[0].tasks[0].succeeded && targets[0].tasks[0].command_line.is_none());
    }

    #[test]
    fn arguments_are_not_copied_past_the_cap() {
        let mut log = Log::new();
        let (template, big) = (log.string("{0}"), log.string(&"a".repeat(100 << 10)));
        let mut ints = vec![F_MESSAGE | F_ARGUMENTS, template, 2_000];
        ints.extend(std::iter::repeat_n(big, 2_000));
        log.record(K_MESSAGE, &ints);
        let bytes = log.end();
        let n = copied(|| {
            let log = parse(&bytes).unwrap();
            assert_eq!(log.messages[0].text.chars().count(), MESSAGE_CHARS + 1);
        });
        assert!(n < 64 << 10, "{n}");
    }

    #[test]
    fn formatting_stops_at_the_cap() {
        let mut log = Log::new();
        let (template, big) = (log.string(&"{0}".repeat(1_365)), log.string(&"a".repeat(100 << 10)));
        log.record(K_MESSAGE, &[F_MESSAGE | F_ARGUMENTS, template, 1, big]);
        let bytes = log.end();
        let n = copied(|| assert_eq!(parse(&bytes).unwrap().messages[0].text.chars().count(), MESSAGE_CHARS + 1));
        assert!(n < 64 << 10, "{n}");
    }

    #[test]
    fn only_the_wanted_global_properties_are_read() {
        let mut log = Log::new();
        let big = log.string(&"a".repeat(100 << 10));
        let tf = log.string("targetframework");
        let mut pairs: Vec<_> = (0..1_000).map(|i| (log.string(&format!("k{i}")), big)).collect();
        pairs.push((tf, big));
        let list = log.list(&pairs);
        log.project(1, 0, list);
        let bytes = log.end();
        let n = copied(|| {
            let log = parse(&bytes).unwrap();
            assert_eq!(log.projects[0].target_framework.as_ref().unwrap().chars().count(), MESSAGE_CHARS + 1);
        });
        assert!(n < 64 << 10, "{n}");
    }

    #[test]
    fn fields_that_are_dropped_are_not_copied() {
        let mut log = Log::new();
        let big = log.string(&"a".repeat(100 << 10));
        for _ in 0..1_000 {
            log.record(K_MESSAGE, &[F_HELP, big]);
        }
        let bytes = log.end();
        assert_eq!(copied(|| assert_eq!(parse(&bytes).unwrap().messages.len(), 1_000)), 0);
        let none = Limits { total_messages: 0, ..Limits::DEFAULT };
        let mut log = Log::new();
        let big = log.string(&"a".repeat(100 << 10));
        log.message(big, (-2, 0, 0));
        let bytes = log.end();
        assert_eq!(copied(|| assert!(limited(&bytes, none).truncated)), 0);
    }

    #[test]
    fn every_kept_string_is_clipped() {
        let mut log = Log::new();
        let big = log.string(&"a".repeat(100 << 10));
        log.record(K_PROJECT_STARTED, &[F_CONTEXT, 1, 1, 0, 0, 0, 0, 0, 0, big, 0, big, 1, 0]);
        log.record(K_TARGET_STARTED, &[F_CONTEXT, 1, 1, 1, 0, 0, 0, 0, big, 0, big, big]);
        log.task(1, 1, 1, big);
        log.record(K_COMMAND_LINE, &[F_CONTEXT, 1, 1, 1, 1, 0, 0, 0, big]);
        log.record(K_MESSAGE, &[F_CODE | F_FILE, big, big]);
        for _ in 0..200 {
            log.target(1, 2, big);
        }
        let log = parse(&log.end()).unwrap();
        let p = &log.projects[0];
        let (t, m) = (&p.targets[0], &log.messages[0]);
        let kept = [&p.file, &p.name, &p.entry_targets, &t.name, &t.tasks[0].name];
        let optional = [&t.file, &t.parent, &t.tasks[0].command_line, &m.code, &m.file];
        for s in kept.into_iter().chain(optional.into_iter().flatten()) {
            assert_eq!(s.chars().count(), MESSAGE_CHARS + 1);
        }
    }

    #[test]
    fn errors_past_the_cap_are_counted_and_not_kept() {
        let mut log = Log::new();
        let text = log.string(&"a".repeat(MESSAGE_CHARS));
        log.project(1, 0, 0);
        for _ in 0..1_000 {
            log.diagnostic(K_ERROR, text, (1, -1, -1));
        }
        log.diagnostic(K_WARNING, text, (-2, -1, -1));
        let log = limited(&log.end(), Limits { errors: 10, warnings: 0, ..Limits::DEFAULT });
        assert_eq!((log.diagnostics.len(), log.projects[0].messages.len()), (10, 10));
        assert_eq!((log.errors, log.warnings, log.projects[0].errors), (1_000, 1, 1_000));
        assert!(log.truncated);
    }

    #[test]
    fn nodes_and_table_entries_are_capped() {
        let mut log = Log::new();
        let name = log.string("n");
        for p in 1..=4 {
            log.project(p, 0, 0);
        }
        for i in 1..=5 {
            log.target(1, i, name);
        }
        for i in 1..=6 {
            log.task(1, 1, i, name);
        }
        let bytes = log.end();
        let limits = Limits { projects: 2, targets: 3, tasks: 4, ..Limits::DEFAULT };
        let log = limited(&bytes, limits);
        let p = &log.projects;
        assert_eq!((p.len(), p[0].targets.len(), p[0].targets[0].tasks.len()), (2, 3, 4));
        assert!(log.truncated);

        let mut log = Log::new();
        (0..100).for_each(|_| {
            log.string("");
            log.list(&[]);
        });
        let bytes = log.end();
        assert!(limited(&bytes, Limits { strings: 10, ..Limits::DEFAULT }).truncated);
        assert!(limited(&bytes, Limits { lists: 10, ..Limits::DEFAULT }).truncated);
        assert!(!parse(&bytes).unwrap().truncated);
    }

    #[test]
    fn everything_kept_fits_one_budget() {
        let mut log = Log::new();
        let text = log.string(&"a".repeat(1_000));
        log.project(1, text, 0);
        for i in 0..100 {
            log.target(1, i, text);
            log.message(text, (1, i, -1));
            log.diagnostic(K_ERROR, text, (1, i, -1));
        }
        let budget = 20_000;
        let log = limited(&log.end(), Limits { budget, ..Limits::DEFAULT });
        let names: usize = log.projects[0].targets.iter().map(|t| t.name.len()).sum();
        let texts: usize = all_messages(&log).chain(&log.diagnostics).map(|m| m.text.len()).sum();
        assert!(names + texts <= budget, "{names} {texts}");
        assert!(log.truncated && log.errors == 100);
    }

    #[test]
    fn control_characters_count_as_the_json_they_become() {
        let mut log = Log::new();
        let text = log.string(&"\u{1}".repeat(1_000));
        log.project(1, text, 0);
        for i in 0..100 {
            log.target(1, i, text);
            log.task(1, i, 1, text);
            log.record(K_COMMAND_LINE, &[F_CONTEXT, 1, 1, i, 1, 0, 0, 0, text]);
            log.message(text, (1, i, -1));
            log.diagnostic(K_ERROR, text, (1, i, -1));
        }
        let budget = 200_000;
        let log = limited(&log.end(), Limits { budget, ..Limits::DEFAULT });
        let json = serde_json::to_string(&log).unwrap().len();
        assert!(log.truncated && json <= budget, "{json}");
        assert!(!log.projects[0].targets.is_empty() && !log.diagnostics.is_empty());
    }

    #[test]
    fn messages_that_are_not_kept_leave_room_for_others() {
        let mut log = Log::new();
        let text = log.string("m");
        log.project(1, 0, 0);
        log.target(1, 1, 0);
        log.target(1, 2, 0);
        (0..5).for_each(|_| log.message(text, (1, 1, -1)));
        log.message(text, (1, 2, -1));
        let log = limited(&log.end(), Limits { node_messages: 2, total_messages: 3, ..Limits::DEFAULT });
        let targets = &log.projects[0].targets;
        assert_eq!((targets[0].messages.len(), targets[1].messages.len()), (2, 1));
        assert!(log.truncated);
    }

    #[test]
    fn a_log_cut_short_returns_what_was_read() {
        let bytes = unzipped("small.binlog");
        for cut in [bytes.len() / 2, bytes.len() - 1] {
            let log = parse(&bytes[..cut]).unwrap();
            assert!(log.incomplete && !log.projects.is_empty());
        }
        for cut in [0, 5, 9] {
            let err = parse(&bytes[..cut]).unwrap_err();
            assert!(err.message.contains("was stopped"), "{}", err.message);
        }
        let mut log = Log::new();
        log.record(K_MESSAGE, &[0]);
        assert!(parse(&log.bytes).unwrap().incomplete, "ends between two records");

        let gz = std::fs::read(fixture("small.binlog")).unwrap();
        let read = |cut: usize| read_from(&gz[..cut], 0, MAX_LOG_BYTES, "x");
        for cut in [gz.len() / 2, gz.len() - 9, gz.len() - 1] {
            let log = read(cut).unwrap();
            assert!(log.incomplete && !log.projects.is_empty());
        }
        for cut in [0, 5, 20] {
            let err = read(cut).unwrap_err();
            assert!(err.message.contains("was stopped"), "{}", err.message);
        }
    }

    #[test]
    fn a_log_that_takes_too_long_to_read_is_refused() {
        let limits = Limits { time: Duration::ZERO, ..Limits::DEFAULT };
        let err = parse_with(&unzipped("small.binlog"), &limits, false).unwrap_err();
        assert!(err.message.contains("takes more than"), "{}", err.message);
    }

    #[test]
    fn a_log_that_expands_past_the_limit_is_refused() {
        let path = fixture("small.binlog");
        let size = unzipped("small.binlog").len() as u64;
        assert!(std::fs::metadata(&path).unwrap().len() < 200_000 && size > 200_000);
        for limit in [200_000, size - 1] {
            let err = read_limited(&path, limit).unwrap_err();
            assert!(err.message.contains("too large") && err.message.contains("bytes"), "{}", err.message);
        }
        assert!(read_limited(&path, size).is_ok());
        assert_eq!(limit_text(MAX_LOG_BYTES), "512 MiB");
    }

    #[test]
    fn only_a_missing_file_is_not_found() {
        assert_eq!(read(&fixture("missing.binlog")).unwrap_err().kind, ErrorKind::NotFound);
        assert_ne!(read(fixture("small.binlog").parent().unwrap()).unwrap_err().kind, ErrorKind::NotFound);
    }
}
