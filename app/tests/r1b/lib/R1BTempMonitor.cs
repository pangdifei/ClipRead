// R1-B global %TEMP% observer: FileSystemWatcher + 250 ms polling + baseline.
// PowerShell 5.1 / .NET Framework compatible C# 5 source.
// Observes only; never writes to the monitored directory.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;

public sealed class R1BTempEntryInfo {
    public string Name;
    public string FullPath;
    public bool IsDirectory;
    public long Length;
    public string CreationTimeUtc;
    public string LastWriteTimeUtc;
    public bool AttributesOk;
    public string AttributeError;
}

public sealed class R1BTempEventInfo {
    public string TimestampUtc;
    public string Kind;
    public string Source;
    public string FullPath;
    public string OldFullPath;
    public bool Exists;
    public bool HasExists;
    public bool IsDirectory;
    public bool HasIsDirectory;
    public long Length;
    public bool HasLength;
    public string CreationTimeUtc;
    public string LastWriteTimeUtc;
    public bool PreBaseline;
    public bool PreBaselineKnown;
    public bool IdentityAmbiguous;
    public string Json;
}

public sealed class R1BTempMonitorStartInfo {
    public bool Started;
    public bool WatcherOk;
    public bool BaselineOk;
    public string StartedAtUtc;
    public string WatcherArmedAtUtc;
    public string BaselineAtUtc;
    public string Error;
    public R1BTempEntryInfo[] Baseline;
}

public sealed class R1BTempMonitorStopInfo {
    public bool Stopped;
    public bool WasStarted;
    public bool DrainTimedOut;
    public bool DisableFailed;
    public bool WatcherDisposeFailed;
    public bool StopEventDisposeFailed;
    public bool DisposeFailed;
    public bool BaselineCacheOverflow;
    public long BaselineCacheDropped;
    public bool CoverageGap;
    public string CoverageGapReason;
    public bool Truncated;
    public string TruncationReason;
    public string TruncatedAtUtc;
    public long EventsTotalObserved;
    public long EventsSaved;
    public long SerializedBytesSaved;
    public int PollFailures;
    public string LastError;
    public string StartedAtUtc;
    public string StoppedAtUtc;
    public R1BTempEventInfo[] Events;
}

public sealed class R1BTempMonitor {
    private const long MaxDefaultBytes = 4194304L;
    private const int MaxDefaultEvents = 20000;
    private const int QuietMs = 300;
    private const int DrainLimitMs = 5000;

    private readonly object gate = new object();
    private readonly List<R1BTempEventInfo> events = new List<R1BTempEventInfo>();
    private readonly List<R1BTempEventInfo> baselineCache = new List<R1BTempEventInfo>();
    private readonly Dictionary<string, string> baselineCreation = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, R1BTempEntryInfo> pollState = new Dictionary<string, R1BTempEntryInfo>(StringComparer.OrdinalIgnoreCase);
    private readonly ManualResetEvent stopEvent = new ManualResetEvent(false);
    private readonly int maxEvents;
    private readonly long maxBytes;

    private string root;
    private string excludeName;
    private FileSystemWatcher watcher;
    private Thread pollThread;
    private bool started;
    private bool stopped;
    private bool stopRequested;
    private bool baselinePending;
    private long lastEventTicks;
    private long eventsObserved;
    private long eventsSaved;
    private long serializedBytesSaved;
    private long baselineCacheBytes;
    private long baselineCacheDropped;
    private bool truncated;
    private bool baselineCacheOverflow;
    private bool coverageGap;
    private string coverageGapReason;
    private bool drainTimedOut;
    private bool disableFailed;
    private bool watcherDisposeFailed;
    private bool stopEventDisposeFailed;
    private int pollFailures;
    private int callbacksInFlight;
    private string lastError;
    private string startedAtUtc;
    private string watcherArmedAtUtc;
    private string baselineAtUtc;
    private string stoppedAtUtc;
    private string truncatedAtUtc;
    private R1BTempEntryInfo[] baselineSnapshot;

    public R1BTempMonitor() : this(MaxDefaultEvents, MaxDefaultBytes) {
    }

    public R1BTempMonitor(int maxEventCount, long maxByteCount) {
        maxEvents = maxEventCount;
        maxBytes = maxByteCount;
        coverageGapReason = "";
        lastError = "";
    }

    public long EventsObserved {
        get { return Interlocked.Read(ref eventsObserved); }
    }

    public bool IsStarted {
        get { lock (gate) { return started; } }
    }

    public R1BTempMonitorStartInfo Start(string watchRoot, string excludedTopLevelName) {
        R1BTempMonitorStartInfo info = new R1BTempMonitorStartInfo();
        info.Started = false;
        info.WatcherOk = false;
        info.BaselineOk = false;
        info.Error = "";
        info.Baseline = new R1BTempEntryInfo[0];
        lock (gate) {
            if (started) {
                info.Error = "monitor already started";
                return info;
            }
            root = watchRoot;
            excludeName = string.IsNullOrEmpty(excludedTopLevelName) ? null : excludedTopLevelName;
            startedAtUtc = UtcNow();
            lastEventTicks = DateTime.UtcNow.Ticks;
            try {
                if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) {
                    throw new DirectoryNotFoundException("TEMP root not found: " + root);
                }
                watcher = new FileSystemWatcher(root);
                watcher.IncludeSubdirectories = false;
                watcher.NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName |
                    NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.CreationTime;
                watcher.InternalBufferSize = 65536;
                watcher.Created += OnCreated;
                watcher.Changed += OnChanged;
                watcher.Deleted += OnDeleted;
                watcher.Renamed += OnRenamed;
                watcher.Error += OnError;
                baselinePending = true;
                watcher.EnableRaisingEvents = true;
                watcherArmedAtUtc = UtcNow();
                info.WatcherOk = true;

                List<R1BTempEntryInfo> baseline = SnapshotEntries();
                baselineSnapshot = baseline.ToArray();
                info.Baseline = baselineSnapshot;
                info.BaselineOk = true;
                baselineAtUtc = UtcNow();
                info.BaselineAtUtc = baselineAtUtc;
                BuildBaselineIndex();
                ResolveBaselineCache();
                baselinePending = false;
                StartPolling();
                started = true;
                info.Started = true;
                info.StartedAtUtc = startedAtUtc;
                info.WatcherArmedAtUtc = watcherArmedAtUtc;
                return info;
            } catch (Exception ex) {
                info.Error = ex.GetType().Name + ": " + ex.Message;
                lastError = AppendError(lastError, info.Error);
                coverageGap = true;
                coverageGapReason = AppendError(coverageGapReason, "monitor start failed: " + info.Error);
                baselinePending = false;
                RollbackStart();
                return info;
            }
        }
    }

    public R1BTempMonitorStartInfo Start(string watchRoot) {
        return Start(watchRoot, "clipread-r1b");
    }

    private void RollbackStart() {
        try {
            if (watcher != null) {
                watcher.EnableRaisingEvents = false;
                watcher.Dispose();
            }
        } catch (Exception ex) {
            lastError = AppendError(lastError, "watcher rollback: " + ex.Message);
        } finally {
            watcher = null;
        }
        try {
            stopEvent.Set();
            if (pollThread != null) {
                pollThread.Join(5000);
            }
        } catch (Exception ex) {
            lastError = AppendError(lastError, "poll rollback: " + ex.Message);
        } finally {
            pollThread = null;
        }
        started = false;
    }

    private void StartPolling() {
        pollThread = new Thread(PollLoop);
        pollThread.IsBackground = true;
        pollThread.Name = "R1BTempPoll";
        pollThread.Start();
    }

    private void PollLoop() {
        while (true) {
            try {
                if (stopRequested) { return; }
                if (stopEvent.WaitOne(250)) { return; }
                SnapshotAndDiff();
            } catch (Exception ex) {
                lock (gate) {
                    pollFailures++;
                    lastError = AppendError(lastError, "poll: " + ex.GetType().Name + ": " + ex.Message);
                    coverageGap = true;
                    coverageGapReason = AppendError(coverageGapReason, "poll failure");
                }
            }
        }
    }

    private void SnapshotAndDiff() {
        List<R1BTempEntryInfo> current = SnapshotEntries();
        Dictionary<string, R1BTempEntryInfo> next = new Dictionary<string, R1BTempEntryInfo>(StringComparer.OrdinalIgnoreCase);
        foreach (R1BTempEntryInfo entry in current) {
            next[EntryKey(entry)] = entry;
        }
        List<R1BTempEntryInfo> previous;
        lock (gate) {
            previous = new List<R1BTempEntryInfo>(pollState.Values);
        }
        foreach (R1BTempEntryInfo entry in current) {
            R1BTempEntryInfo old;
            if (!TryGetPollEntry(EntryKey(entry), out old)) {
                AddEvent("created", "poll", entry, null, entry.AttributesOk);
            } else if (AttrsChanged(old, entry)) {
                AddEvent("modified", "poll", entry, null, entry.AttributesOk);
            }
        }
        foreach (R1BTempEntryInfo oldEntry in previous) {
            if (!next.ContainsKey(EntryKey(oldEntry))) {
                R1BTempEntryInfo gone = CloneAsMissing(oldEntry);
                AddEvent("deleted", "poll", gone, null, oldEntry.AttributesOk);
            }
        }
        lock (gate) {
            pollState.Clear();
            foreach (KeyValuePair<string, R1BTempEntryInfo> pair in next) {
                pollState[pair.Key] = pair.Value;
            }
        }
    }

    private bool TryGetPollEntry(string key, out R1BTempEntryInfo entry) {
        lock (gate) {
            return pollState.TryGetValue(key, out entry);
        }
    }

    private static bool AttrsChanged(R1BTempEntryInfo a, R1BTempEntryInfo b) {
        if (!a.AttributesOk || !b.AttributesOk) {
            return false;
        }
        if (a.IsDirectory != b.IsDirectory) { return true; }
        if (!a.IsDirectory && a.Length != b.Length) { return true; }
        return !string.Equals(a.LastWriteTimeUtc, b.LastWriteTimeUtc, StringComparison.Ordinal);
    }

    private void OnCreated(object sender, FileSystemEventArgs e) {
        InCallback(delegate { AddPathEvent("created", "watcher", e.FullPath, null); });
    }

    private void OnChanged(object sender, FileSystemEventArgs e) {
        InCallback(delegate { AddPathEvent("modified", "watcher", e.FullPath, null); });
    }

    private void OnDeleted(object sender, FileSystemEventArgs e) {
        InCallback(delegate { AddPathEvent("deleted", "watcher", e.FullPath, null); });
    }

    private void OnRenamed(object sender, RenamedEventArgs e) {
        InCallback(delegate { AddPathEvent("renamed", "watcher", e.FullPath, e.OldFullPath); });
    }

    private void OnError(object sender, ErrorEventArgs e) {
        InCallback(delegate {
            lock (gate) {
                coverageGap = true;
                Exception ex = e.GetException();
                string message = ex == null ? "" : ex.GetType().Name + ": " + ex.Message;
                coverageGapReason = AppendError(coverageGapReason, "watcher error: " + message);
                lastError = AppendError(lastError, "watcher error: " + message);
            }
        });
    }

    private void InCallback(Action action) {
        Interlocked.Increment(ref callbacksInFlight);
        try {
            action();
        } catch (Exception ex) {
            lock (gate) {
                coverageGap = true;
                coverageGapReason = AppendError(coverageGapReason, "watcher callback failed: " + ex.Message);
                lastError = AppendError(lastError, "watcher callback failed: " + ex.Message);
            }
        } finally {
            Interlocked.Decrement(ref callbacksInFlight);
        }
    }

    private void AddPathEvent(string kind, string source, string fullPath, string oldFullPath) {
        if (IsExcluded(fullPath) || (!string.IsNullOrEmpty(oldFullPath) && IsExcluded(oldFullPath))) {
            return;
        }
        R1BTempEntryInfo entry;
        bool attrsOk = true;
        try {
            entry = ReadEntry(fullPath);
        } catch (Exception) {
            entry = new R1BTempEntryInfo();
            entry.FullPath = fullPath;
            entry.Name = SafeName(fullPath);
            entry.AttributesOk = false;
            attrsOk = false;
        }
        AddEvent(kind, source, entry, oldFullPath, attrsOk);
    }

    private bool IsExcluded(string fullPath) {
        if (string.IsNullOrEmpty(fullPath) || string.IsNullOrEmpty(excludeName)) {
            return false;
        }
        string name;
        try { name = Path.GetFileName(fullPath.TrimEnd('\\')); }
        catch (Exception) { return false; }
        return string.Equals(name, excludeName, StringComparison.OrdinalIgnoreCase);
    }

    private void AddEvent(string kind, string source, R1BTempEntryInfo entry, string oldFullPath, bool attrsOk) {
        Interlocked.Increment(ref eventsObserved);
        Interlocked.Exchange(ref lastEventTicks, DateTime.UtcNow.Ticks);
        R1BTempEventInfo ev = new R1BTempEventInfo();
        ev.TimestampUtc = UtcNow();
        ev.Kind = kind;
        ev.Source = source;
        ev.FullPath = entry != null ? entry.FullPath : "";
        ev.OldFullPath = oldFullPath == null ? "" : oldFullPath;
        ev.HasExists = true;
        ev.Exists = entry != null && entry.AttributesOk && (File.Exists(entry.FullPath) || Directory.Exists(entry.FullPath));
        if (entry != null && entry.AttributesOk) {
            ev.HasIsDirectory = true;
            ev.IsDirectory = entry.IsDirectory;
            if (!entry.IsDirectory) {
                ev.HasLength = true;
                ev.Length = entry.Length;
            } else {
                ev.HasLength = false;
            }
            ev.CreationTimeUtc = entry.CreationTimeUtc;
            ev.LastWriteTimeUtc = entry.LastWriteTimeUtc;
        } else {
            ev.HasIsDirectory = false;
            ev.HasLength = false;
            ev.CreationTimeUtc = "";
            ev.LastWriteTimeUtc = "";
        }
        ev.IdentityAmbiguous = !attrsOk || (entry != null && !entry.AttributesOk);
        lock (gate) {
            if (baselinePending) {
                AddToBaselineCache(ev);
                return;
            }
            ev.PreBaselineKnown = true;
            ev.PreBaseline = IsPreBaseline(ev);
            FinalizeEvent(ev);
        }
    }

    private void AddToBaselineCache(R1BTempEventInfo ev) {
        // Conservative provisional JSON: false is longer than true.
        ev.PreBaselineKnown = true;
        ev.PreBaseline = false;
        string provisional = BuildEventJson(ev);
        int bytes = Encoding.UTF8.GetByteCount(provisional);
        if (baselineCache.Count >= maxEvents || baselineCacheBytes + bytes > maxBytes) {
            baselineCacheOverflow = true;
            baselineCacheDropped++;
            coverageGap = true;
            coverageGapReason = AppendError(coverageGapReason, "baseline cache overflow");
            return;
        }
        baselineCache.Add(ev);
        baselineCacheBytes += bytes;
        if (baselineCache.Count >= maxEvents || baselineCacheBytes >= maxBytes) {
            baselineCacheOverflow = true;
            coverageGap = true;
            coverageGapReason = AppendError(coverageGapReason, "baseline cache reached limit");
        }
    }

    private void ResolveBaselineCache() {
        // caller holds gate
        foreach (R1BTempEventInfo ev in baselineCache) {
            ev.PreBaselineKnown = true;
            ev.PreBaseline = IsPreBaseline(ev);
            FinalizeEvent(ev);
        }
        baselineCache.Clear();
        baselineCacheBytes = 0;
    }

    private void FinalizeEvent(R1BTempEventInfo ev) {
        // caller holds gate
        if (truncated) { return; }
        ev.Json = BuildEventJson(ev);
        int bytes = Encoding.UTF8.GetByteCount(ev.Json);
        bool byCount = events.Count >= maxEvents;
        bool byBytes = serializedBytesSaved + bytes > maxBytes;
        if (byCount || byBytes) {
            MarkTruncated(byCount, byBytes);
            return;
        }
        events.Add(ev);
        eventsSaved++;
        serializedBytesSaved += bytes;
        if (events.Count >= maxEvents || serializedBytesSaved >= maxBytes) {
            bool hitCount = events.Count >= maxEvents;
            bool hitBytes = serializedBytesSaved >= maxBytes;
            MarkTruncated(hitCount, hitBytes);
        }
    }

    private void MarkTruncated(bool byCount, bool byBytes) {
        if (!truncated) {
            truncatedAtUtc = UtcNow();
        }
        truncated = true;
        if (byCount) {
            truncationReason = AppendReason(truncationReason, "count");
        }
        if (byBytes) {
            truncationReason = AppendReason(truncationReason, "bytes");
        }
        coverageGap = true;
        coverageGapReason = AppendError(coverageGapReason, "event stream truncated");
    }

    private string truncationReason = "";

    private static string AppendReason(string current, string addition) {
        if (string.IsNullOrEmpty(current)) { return addition; }
        if (current.IndexOf(addition, StringComparison.Ordinal) >= 0) { return current; }
        return current + "," + addition;
    }

    private bool IsPreBaseline(R1BTempEventInfo ev) {
        if (ev == null || string.IsNullOrEmpty(ev.FullPath)) {
            return false;
        }
        string creation;
        if (!baselineCreation.TryGetValue(EventKey(ev.FullPath, ev.CreationTimeUtc), out creation)) {
            return false;
        }
        if (string.IsNullOrEmpty(creation) || string.IsNullOrEmpty(ev.CreationTimeUtc)) {
            return true;
        }
        return string.Equals(creation, ev.CreationTimeUtc, StringComparison.Ordinal);
    }

    private static string EventKey(string fullPath, string creationTimeUtc) {
        string creation = string.IsNullOrEmpty(creationTimeUtc) ? "ctime-unknown" : creationTimeUtc;
        return fullPath + "|" + creation;
    }

    private static string EntryKey(R1BTempEntryInfo entry) {
        return EventKey(entry.FullPath, entry.CreationTimeUtc);
    }

    private static string BuildEventJson(R1BTempEventInfo ev) {
        StringBuilder sb = new StringBuilder(512);
        sb.Append('{');
        AppendStringField(sb, "timestampUtc", ev.TimestampUtc, true);
        AppendStringField(sb, "kind", ev.Kind, false);
        AppendStringField(sb, "source", ev.Source, false);
        AppendStringField(sb, "fullPath", ev.FullPath, false);
        AppendStringField(sb, "oldFullPath", ev.OldFullPath, false);
        sb.Append(",\"exists\":");
        sb.Append(ev.HasExists ? (ev.Exists ? "true" : "false") : "null");
        sb.Append(",\"isDirectory\":");
        sb.Append(ev.HasIsDirectory ? (ev.IsDirectory ? "true" : "false") : "null");
        sb.Append(",\"length\":");
        sb.Append(ev.HasLength ? ev.Length.ToString(CultureInfo.InvariantCulture) : "null");
        AppendNullableStringField(sb, "creationTimeUtc", ev.CreationTimeUtc);
        AppendNullableStringField(sb, "lastWriteTimeUtc", ev.LastWriteTimeUtc);
        sb.Append(",\"preBaseline\":");
        if (!ev.PreBaselineKnown) {
            sb.Append("null");
        } else {
            sb.Append(ev.PreBaseline ? "true" : "false");
        }
        sb.Append(",\"preBaselineKnown\":");
        sb.Append(ev.PreBaselineKnown ? "true" : "false");
        sb.Append(",\"identityAmbiguous\":");
        sb.Append(ev.IdentityAmbiguous ? "true" : "false");
        sb.Append('}');
        return sb.ToString();
    }

    private static void AppendNullableStringField(StringBuilder sb, string name, string value) {
        sb.Append(',');
        AppendStringField(sb, name, value, true);
    }

    private static void AppendStringField(StringBuilder sb, string name, string value, bool first) {
        if (!first) { sb.Append(','); }
        AppendQuoted(sb, name);
        sb.Append(':');
        if (value == null) {
            sb.Append("null");
        } else {
            AppendQuoted(sb, value);
        }
    }

    private static void AppendQuoted(StringBuilder sb, string value) {
        sb.Append('"');
        if (value != null) {
            foreach (char c in value) {
                switch (c) {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) {
                            sb.Append("\\u");
                            sb.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        } else {
                            sb.Append(c);
                        }
                        break;
                }
            }
        }
        sb.Append('"');
    }

    private List<R1BTempEntryInfo> SnapshotEntries() {
        List<R1BTempEntryInfo> list = new List<R1BTempEntryInfo>();
        string[] paths = Directory.GetFileSystemEntries(root);
        foreach (string path in paths) {
            if (IsExcluded(path)) { continue; }
            try {
                list.Add(ReadEntry(path));
            } catch (Exception ex) {
                R1BTempEntryInfo entry = new R1BTempEntryInfo();
                entry.FullPath = path;
                entry.Name = SafeName(path);
                entry.AttributesOk = false;
                entry.AttributeError = ex.GetType().Name + ": " + ex.Message;
                list.Add(entry);
            }
        }
        return list;
    }

    private static R1BTempEntryInfo ReadEntry(string path) {
        R1BTempEntryInfo entry = new R1BTempEntryInfo();
        entry.FullPath = path;
        entry.Name = SafeName(path);
        entry.AttributesOk = false;
        entry.AttributeError = "";
        FileSystemInfo info = Directory.Exists(path) ? (FileSystemInfo)new DirectoryInfo(path) : (FileSystemInfo)new FileInfo(path);
        entry.IsDirectory = info is DirectoryInfo;
        entry.CreationTimeUtc = info.CreationTimeUtc.ToString("o", CultureInfo.InvariantCulture);
        entry.LastWriteTimeUtc = info.LastWriteTimeUtc.ToString("o", CultureInfo.InvariantCulture);
        if (!entry.IsDirectory) {
            entry.Length = ((FileInfo)info).Length;
        }
        entry.AttributesOk = true;
        return entry;
    }

    private static string SafeName(string path) {
        try { return Path.GetFileName(path.TrimEnd('\\')); }
        catch (Exception) { return path; }
    }

    private static R1BTempEntryInfo CloneAsMissing(R1BTempEntryInfo source) {
        R1BTempEntryInfo clone = new R1BTempEntryInfo();
        clone.Name = source.Name;
        clone.FullPath = source.FullPath;
        clone.IsDirectory = source.IsDirectory;
        clone.Length = source.Length;
        clone.CreationTimeUtc = source.CreationTimeUtc;
        clone.LastWriteTimeUtc = source.LastWriteTimeUtc;
        clone.AttributesOk = source.AttributesOk;
        clone.AttributeError = source.AttributeError;
        return clone;
    }

    private void BuildBaselineIndex() {
        // caller holds gate
        baselineCreation.Clear();
        if (baselineSnapshot == null) { return; }
        foreach (R1BTempEntryInfo entry in baselineSnapshot) {
            baselineCreation[EntryKey(entry)] = entry.CreationTimeUtc == null ? "" : entry.CreationTimeUtc;
            pollState[EntryKey(entry)] = entry;
        }
    }

    public R1BTempMonitorStopInfo Stop() {
        R1BTempMonitorStopInfo info = new R1BTempMonitorStopInfo();
        info.Events = new R1BTempEventInfo[0];
        Thread thread = null;
        FileSystemWatcher toDispose = null;
        bool joinOk = true;
        lock (gate) {
            info.WasStarted = started || stopped;
            if (stopped) {
                FillStopInfo(info);
                return info;
            }
            if (!started) {
                info.Stopped = false;
                info.CoverageGap = true;
                info.CoverageGapReason = AppendError(coverageGapReason, "monitor was not started");
                info.EventsTotalObserved = Interlocked.Read(ref eventsObserved);
                info.PollFailures = pollFailures;
                info.LastError = lastError;
                return info;
            }
            stopRequested = true;
            started = false;
            stopped = true;
            stoppedAtUtc = UtcNow();
            thread = pollThread;
            toDispose = watcher;
            stopEvent.Set();
        }
        if (thread != null && !thread.Join(5000)) {
            joinOk = false;
            lock (gate) {
                coverageGap = true;
                coverageGapReason = AppendError(coverageGapReason, "poll thread join timeout");
            }
        }
        if (!joinOk) {
            // Do not dispose stopEvent while the poll thread may still use it.
            lock (gate) { FillStopInfo(info); }
            return info;
        }
        if (toDispose != null) {
            try {
                toDispose.EnableRaisingEvents = false;
            } catch (Exception ex) {
                lock (gate) {
                    disableFailed = true;
                    coverageGap = true;
                    coverageGapReason = AppendError(coverageGapReason, "watcher disable failed: " + ex.Message);
                    lastError = AppendError(lastError, "watcher disable failed: " + ex.Message);
                }
            }
        }
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(DrainLimitMs);
        while (true) {
            long inFlight = Interlocked.CompareExchange(ref callbacksInFlight, 0, 0);
            long ticks = Interlocked.Read(ref lastEventTicks);
            double idleMs = TimeSpan.FromTicks(DateTime.UtcNow.Ticks - ticks).TotalMilliseconds;
            if (inFlight == 0 && idleMs >= QuietMs) { break; }
            if (DateTime.UtcNow >= deadline) {
                lock (gate) {
                    drainTimedOut = true;
                    coverageGap = true;
                    coverageGapReason = AppendError(coverageGapReason, "drain timeout (5000 ms)");
                }
                break;
            }
            Thread.Sleep(25);
        }
        if (toDispose != null) {
            try {
                toDispose.Dispose();
            } catch (Exception ex) {
                lock (gate) {
                    watcherDisposeFailed = true;
                    coverageGap = true;
                    coverageGapReason = AppendError(coverageGapReason, "watcher dispose failed: " + ex.Message);
                    lastError = AppendError(lastError, "watcher dispose failed: " + ex.Message);
                }
            }
        }
        try { stopEvent.Dispose(); } catch (Exception ex) {
            lock (gate) {
                stopEventDisposeFailed = true;
                coverageGap = true;
                coverageGapReason = AppendError(coverageGapReason, "stopEvent dispose failed: " + ex.Message);
                lastError = AppendError(lastError, "stopEvent dispose failed: " + ex.Message);
            }
        }
        lock (gate) {
            watcher = null;
            pollThread = null;
            if (!joinOk) { coverageGap = true; }
            FillStopInfo(info);
        }
        return info;
    }

    private void FillStopInfo(R1BTempMonitorStopInfo info) {
        info.Stopped = stopped;
        info.StoppedAtUtc = stoppedAtUtc;
        info.DrainTimedOut = drainTimedOut;
        info.DisableFailed = disableFailed;
        info.WatcherDisposeFailed = watcherDisposeFailed;
        info.StopEventDisposeFailed = stopEventDisposeFailed;
        info.DisposeFailed = (watcherDisposeFailed || stopEventDisposeFailed);
        info.BaselineCacheOverflow = baselineCacheOverflow;
        info.BaselineCacheDropped = baselineCacheDropped;
        info.CoverageGap = coverageGap;
        info.CoverageGapReason = coverageGapReason;
        info.Truncated = truncated;
        info.TruncationReason = truncationReason;
        info.TruncatedAtUtc = truncatedAtUtc;
        info.EventsTotalObserved = Interlocked.Read(ref eventsObserved);
        info.EventsSaved = eventsSaved;
        info.SerializedBytesSaved = serializedBytesSaved;
        info.PollFailures = pollFailures;
        info.LastError = lastError;
        info.StartedAtUtc = startedAtUtc;
        info.Events = events.ToArray();
    }

    public R1BTempEntryInfo[] GetBaseline() {
        lock (gate) {
            if (baselineSnapshot == null) { return new R1BTempEntryInfo[0]; }
            return baselineSnapshot;
        }
    }

    private static string AppendError(string current, string addition) {
        if (string.IsNullOrEmpty(current)) { return addition; }
        if (string.IsNullOrEmpty(addition)) { return current; }
        return current + "; " + addition;
    }

    private static string UtcNow() {
        return DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
    }
}
