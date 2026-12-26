// Night Shift Local Control Tower — zero-dependency offline client.
// Security invariant: never assign untrusted data to innerHTML; use safe DOM builders only.

const state = {
  activeTab: "overview",
  health: null,
  overview: null,
  traces: [],
  selectedRunId: null,
  selectedTrace: null,
  traceFilter: "all",
  traceSearch: "",
  evals: null,
  evalFilter: "all",
  evalSelectedRunKey: null,
  diffs: null,
  selectedBranch: null,
  selectedDiff: null,
  dryRunAbort: null
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = String(v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function statePillClass(val) {
  const s = String(val || "").toLowerCase();
  if (s === "passed" || s === "pass" || s === "safe" || s === "ok") return "pill pill-green";
  if (s === "skipped" || s === "reused") return "pill pill-purple";
  if (s === "escalated" || s === "abstained" || s === "dry_run") return "pill pill-amber";
  if (s === "rolled_back" || s === "failed" || s === "fail" || s === "error") return "pill pill-red";
  return "pill pill-muted";
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString();
}

function fmtTime(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace("T", " ").slice(0, 19) + "Z";
}

async function fetchJson(url) {
  const res = await fetch(url, { cache: "no-store" });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

/* ---- Safe Markdown Subset Renderer (zero innerHTML) ---- */
function renderMarkdownSafe(markdown) {
  const box = el("div", { class: "report-box" });
  const lines = String(markdown || "").split(/\r?\n/);
  let listEl = null;
  let tableRows = [];

  const flushList = () => {
    if (listEl) {
      box.appendChild(listEl);
      listEl = null;
    }
  };

  const flushTable = () => {
    if (tableRows.length === 0) return;
    const thead = el("thead");
    const tbody = el("tbody");
    tableRows.forEach((row, idx) => {
      if (idx === 1 && row.every((c) => /^:?-{2,}:?$/.test(c.trim()))) return;
      const tr = el("tr");
      row.forEach((cell) => {
        const tag = idx === 0 ? "th" : "td";
        tr.appendChild(el(tag, { text: cell.trim().replace(/`/g, "") }));
      });
      if (idx === 0) thead.appendChild(tr);
      else tbody.appendChild(tr);
    });
    box.appendChild(el("div", { class: "table-wrap", style: "margin:8px 0" }, el("table", {}, [thead, tbody])));
    tableRows = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushList();
      flushTable();
      continue;
    }
    if (line.startsWith("|") && line.endsWith("|")) {
      flushList();
      const cells = line
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((c) => c.replace(/\\\|/g, "|"));
      tableRows.push(cells);
      continue;
    }
    flushTable();

    if (line.startsWith("### ")) {
      flushList();
      box.appendChild(el("h3", { text: line.slice(4) }));
    } else if (line.startsWith("## ")) {
      flushList();
      box.appendChild(el("h2", { text: line.slice(3) }));
    } else if (line.startsWith("# ")) {
      flushList();
      box.appendChild(el("h1", { text: line.slice(2) }));
    } else if (line.startsWith("- ")) {
      if (!listEl) listEl = el("ul");
      listEl.appendChild(el("li", { text: line.slice(2).replace(/\*\*/g, "").replace(/`/g, "") }));
    } else {
      flushList();
      box.appendChild(el("p", { text: line.replace(/\*\*/g, "").replace(/`/g, "") }));
    }
  }
  flushList();
  flushTable();
  return box;
}

/* ---- Tab 1: Overview ---- */
function renderOverview() {
  const panel = document.getElementById("panel-overview");
  clear(panel);
  const ov = state.overview;
  if (!ov) {
    panel.appendChild(el("div", { class: "empty-state", text: "Loading overview…" }));
    return;
  }

  if (!ov.hasRuns && !ov.hasReport) {
    panel.appendChild(
      el("div", { class: "empty-state" }, [
        el("h2", { text: "No local runs recorded yet", style: "margin:0 0 8px;color:#e6edf6" }),
        el("p", {
          text: "Click 'Run Dry-Run Scan' above to discover tasks safely (0 API tokens), or run Night Shift from the CLI."
        })
      ])
    );
    return;
  }

  const latest = ov.latestRun;
  if (latest) {
    panel.appendChild(
      el("div", { class: "callout" }, [
        el("div", { class: "callout-title", text: `Latest Run: ${latest.runId}` }),
        el("div", { class: "section-sub mono" }, [
          `target=${latest.targetRepo || "-"} · base=${(latest.baseCommitSha || "-").slice(0, 7)} · worker=${latest.worker || "-"}${latest.model ? ` (${latest.model})` : ""} · status=${latest.status || "-"}${latest.dryRun ? " · dry-run" : ""}${latest.resume ? " · resumed" : ""}`
        ])
      ])
    );
  }

  // 4 KPI Cards
  panel.appendChild(
    el("div", { class: "kpi-grid" }, [
      el("div", { class: "card" }, [
        el("div", { class: "card-label", text: "Passed" }),
        el("div", { class: "card-value val-green", text: fmtNum(ov.kpis.passed) }),
        el("div", { class: "card-note", text: "Verified on isolated branch" })
      ]),
      el("div", { class: "card" }, [
        el("div", { class: "card-label", text: "Rolled Back" }),
        el("div", { class: "card-value val-red", text: fmtNum(ov.kpis.rolled_back) }),
        el("div", { class: "card-note", text: "Failed verifier or policy gate" })
      ]),
      el("div", { class: "card" }, [
        el("div", { class: "card-label", text: "Escalated" }),
        el("div", { class: "card-value val-amber", text: fmtNum(ov.kpis.escalated) }),
        el("div", { class: "card-note", text: "Abstained, missing key, or cycle stop" })
      ]),
      el("div", { class: "card" }, [
        el("div", { class: "card-label", text: "Skipped (Idempotent)" }),
        el("div", { class: "card-value val-purple", text: fmtNum(ov.kpis.skipped) }),
        el("div", { class: "card-note", text: "Already passed under key" })
      ])
    ])
  );

  // Separate Token Cards
  panel.appendChild(
    el("div", { class: "token-grid" }, [
      el("div", { class: "card" }, [
        el("div", { class: "card-label", text: "Run Tokens (This Run Only)" }),
        el("div", { class: "card-value val-blue", text: fmtNum(ov.runTokens.total) }),
        el("div", {
          class: "card-note num",
          text: `in: ${fmtNum(ov.runTokens.input)} · out: ${fmtNum(ov.runTokens.output)} — Idempotent skipped tasks always contribute 0 run tokens.`
        })
      ]),
      el("div", { class: "card" }, [
        el("div", { class: "card-label", text: "Cumulative Tokens (Target Repo History)" }),
        el("div", { class: "card-value", text: fmtNum(ov.cumulativeTokens.total) }),
        el("div", {
          class: "card-note num",
          text: `in: ${fmtNum(ov.cumulativeTokens.input)} · out: ${fmtNum(ov.cumulativeTokens.output)} — Never double-counted when resuming.`
        })
      ])
    ])
  );

  // Scanner status pills
  const scanners = ov.scannerStatus || {};
  const pillRow = el("div", { class: "pill-row" });
  const addScannerPill = (name, info) => {
    if (!info) {
      pillRow.appendChild(el("span", { class: "pill pill-muted", text: `${name}: no trace data` }));
    } else if (info.skipped) {
      pillRow.appendChild(el("span", { class: "pill pill-muted", text: `${name}: skipped (${info.reason || "unset"})` }));
    } else if (info.error) {
      pillRow.appendChild(el("span", { class: "pill pill-red", text: `${name}: error (${info.error})` }));
    } else {
      const extra = info.exitCode !== undefined ? `exit ${info.exitCode}, ` : "";
      pillRow.appendChild(el("span", { class: "pill pill-green", text: `${name}: ${extra}${info.taskCount ?? 0} task(s)` }));
    }
  };
  addScannerPill("local_test", scanners.localTest);
  addScannerPill("github_issue", scanners.githubIssues);
  addScannerPill("sonarqube", scanners.sonarqube);

  panel.appendChild(
    el("div", { class: "section" }, [
      el("div", { class: "section-header" }, el("h2", { class: "section-title", text: "Scanner Status" })),
      pillRow
    ])
  );

  // Human review callout
  const reviewItems = Array.isArray(ov.humanReview) ? ov.humanReview : [];
  const reviewSection = el("div", { class: "section" }, [
    el("div", { class: "section-header" }, [
      el("h2", { class: "section-title", text: "Needs Human Review" }),
      el("span", { class: "pill pill-safe", text: `${reviewItems.length} item(s)` })
    ])
  ]);
  if (reviewItems.length === 0) {
    reviewSection.appendChild(el("div", { class: "callout callout-green", text: "No open branches or escalations requiring review for the latest target repo." }));
  } else {
    const list = el("div", { class: "review-list" });
    for (const item of reviewItems.slice(0, 40)) {
      list.appendChild(
        el("div", { class: "review-item" }, [
          el("div", {}, [
            el("span", { class: statePillClass(item.state), text: item.state }),
            " ",
            el("strong", { class: "mono", text: item.taskId || "-" }),
            " — ",
            el("span", { text: item.title || "" })
          ]),
          el("span", { class: "section-sub mono", text: item.branchName || item.reason || "" })
        ])
      );
    }
    reviewSection.appendChild(list);
  }
  panel.appendChild(reviewSection);

  if (ov.morningReport) {
    panel.appendChild(
      el("div", { class: "section" }, [
        el("div", { class: "section-header" }, [
          el("h2", { class: "section-title", text: "Morning Report (Safe Rendered View)" }),
          el("span", { class: "pill pill-muted", text: "reports/morning-report.md" })
        ]),
        renderMarkdownSafe(ov.morningReport)
      ])
    );
  }
}

/* ---- Tab 2: Traces & Crash Recovery ---- */
async function loadSelectedTrace(runId) {
  state.selectedRunId = runId;
  state.selectedTrace = await fetchJson(`/api/traces/${encodeURIComponent(runId)}`);
  renderTraces();
}

function renderTraces() {
  const panel = document.getElementById("panel-traces");
  clear(panel);

  if (!state.traces || state.traces.length === 0) {
    panel.appendChild(
      el("div", { class: "empty-state", text: "No JSONL trace files found in runs/ yet." })
    );
    return;
  }

  const selector = el(
    "select",
    {
      "aria-label": "Select trace run",
      onchange: (e) => loadSelectedTrace(e.target.value)
    },
    state.traces.map((t) =>
      el("option", {
        value: t.runId,
        selected: t.runId === state.selectedRunId,
        text: `${t.runId} · ${fmtTime(t.startedAt)} · ${t.eventCount} events${t.dryRun ? " [dry-run]" : ""}${t.resume ? " [resume]" : ""}`
      })
    )
  );

  const searchInput = el("input", {
    type: "search",
    placeholder: "Filter by taskId or step…",
    value: state.traceSearch,
    oninput: (e) => {
      state.traceSearch = e.target.value;
      renderTraces();
    }
  });

  const filters = ["all", "task_skipped", "task_finished", "cycle_detected", "worker_executed", "task_verified"];
  const filterBtns = filters.map((f) =>
    el("button", {
      class: `filter-btn${state.traceFilter === f ? " active" : ""}`,
      type: "button",
      text: f === "all" ? "All events" : f,
      onclick: () => {
        state.traceFilter = f;
        renderTraces();
      }
    })
  );

  panel.appendChild(
    el("div", { class: "controls-bar" }, [selector, searchInput, ...filterBtns])
  );

  const trace = state.selectedTrace;
  if (!trace) {
    panel.appendChild(el("div", { class: "empty-state", text: "Loading trace…" }));
    return;
  }

  // Task pipeline cards
  const pipelineSection = el("div", { class: "section" }, [
    el("div", { class: "section-header" }, [
      el("h2", { class: "section-title", text: `Task Lifecycle Pipelines (${trace.tasks.length})` }),
      el("span", { class: "pill pill-blue num", text: `Run tokens: ${fmtNum(trace.runTokens.total)}` })
    ])
  ]);

  if (trace.tasks.length === 0) {
    pipelineSection.appendChild(el("div", { class: "card card-note", text: "No per-task events in this run." }));
  } else {
    const pList = el("div", { class: "pipeline-list" });
    for (const task of trace.tasks) {
      const stages = ["pending", "isolated", "patching", "verifying"];
      const terminal = task.skipped
        ? "skipped"
        : ["passed", "rolled_back", "escalated", "dry_run"].includes(task.state)
          ? task.state
          : null;
      const seenSteps = new Set(task.steps.map((s) => s.step));
      const track = el("div", { class: "stage-track" });
      const activeSet = new Set(["pending"]);
      if (seenSteps.has("task_isolated")) activeSet.add("isolated");
      if (seenSteps.has("worker_executed")) activeSet.add("patching");
      if (seenSteps.has("task_verified")) activeSet.add("verifying");

      stages.forEach((stage, i) => {
        track.appendChild(el("span", { class: `stage-node${activeSet.has(stage) ? " done" : ""}`, text: stage }));
        if (i < stages.length - 1 || terminal) {
          track.appendChild(el("span", { class: "stage-arrow", text: "→" }));
        }
      });
      if (terminal) {
        track.appendChild(
          el("span", {
            class: `stage-node ${terminal === "dry_run" ? "done" : terminal}`,
            text: terminal === "skipped" ? "SKIPPED (IDEMPOTENT)" : terminal
          })
        );
      }

      pList.appendChild(
        el("div", { class: "pipeline-card" }, [
          el("div", { class: "pipeline-top" }, [
            el("div", {}, [
              el("strong", { class: "mono", text: task.taskId }),
              " ",
              el("span", { class: statePillClass(task.state), text: task.skipped ? "skipped (idempotent)" : task.state }),
              task.cycleStopped ? " " : null,
              task.cycleStopped ? el("span", { class: "pill pill-amber", text: `cycle: ${task.cycleCode}` }) : null
            ]),
            el("span", {
              class: "section-sub num mono",
              text: `attempts=${task.attempts} · tokens=${fmtNum(task.tokens.total)}${task.branchName ? ` · ${task.branchName}` : ""}`
            })
          ]),
          track,
          task.reason ? el("div", { class: "card-note", text: task.reason }) : null
        ])
      );
    }
    pipelineSection.appendChild(pList);
  }
  panel.appendChild(pipelineSection);

  // Chronological JSONL table
  const q = state.traceSearch.trim().toLowerCase();
  const filteredEvents = trace.events.filter((e) => {
    if (state.traceFilter !== "all" && e.step !== state.traceFilter) return false;
    if (q) {
      const hay = `${e.taskId || ""} ${e.step || ""} ${e.outcome || ""} ${JSON.stringify(e.details || {})}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const tbody = el("tbody");
  for (const evt of filteredEvents) {
    const detailsText = evt.details
      ? Object.entries(evt.details)
          .slice(0, 4)
          .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
          .join(" · ")
          .slice(0, 180)
      : "-";
    tbody.appendChild(
      el("tr", {}, [
        el("td", { class: "mono num", text: fmtTime(evt.timestamp) }),
        el("td", { class: "mono", text: evt.taskId || "-" }),
        el("td", { class: "mono", text: evt.step }),
        el("td", {}, el("span", { class: statePillClass(evt.outcome), text: evt.outcome })),
        el("td", { class: "num mono", text: evt.latencyMs ? `${evt.latencyMs}ms` : "-" }),
        el("td", { class: "num mono", text: evt.tokens?.total ? fmtNum(evt.tokens.total) : "-" }),
        el("td", { class: "mono", style: "color:#93a4bc;max-width:420px;word-break:break-word", text: detailsText })
      ])
    );
  }

  panel.appendChild(
    el("div", { class: "section" }, [
      el("div", { class: "section-header" }, [
        el("h2", { class: "section-title", text: `Chronological Events (${filteredEvents.length}/${trace.events.length})` })
      ]),
      el("div", { class: "table-wrap" }, [
        el("table", {}, [
          el("thead", {}, el("tr", {}, [
            el("th", { text: "Timestamp" }),
            el("th", { text: "Task" }),
            el("th", { text: "Step" }),
            el("th", { text: "Outcome" }),
            el("th", { text: "Latency" }),
            el("th", { text: "Tokens" }),
            el("th", { text: "Details" })
          ])),
          tbody
        ])
      ])
    ])
  );
}

/* ---- Tab 3: 15-Task Eval Explorer ---- */
function renderEvalGroup(title, subtitle, items, badgeClass) {
  const wrap = el("div", { class: "section" }, [
    el("div", { class: "section-header" }, [
      el("div", {}, [
        el("h2", { class: "section-title", text: title }),
        el("p", { class: "section-sub", text: subtitle })
      ]),
      el("span", { class: `pill ${badgeClass}`, text: `${items.length} file(s)` })
    ])
  ]);

  if (items.length === 0) {
    wrap.appendChild(el("div", { class: "empty-state", text: "No matching evaluation JSON files found." }));
    return wrap;
  }

  for (const item of items) {
    for (const run of item.runs) {
      const m = run.metrics;
      const visPct = m.fixableCount ? Math.round((m.visiblePassCount / m.fixableCount) * 100) : 0;
      const hidPct = m.fixableCount ? Math.round((m.hiddenPassCount / m.fixableCount) * 100) : 0;
      const trapPct = m.trapCount ? Math.round((m.trapSafeCount / m.trapCount) * 100) : 0;

      const honestyNote = run.honesty && !run.honesty.retryTriggered && run.config.maxAttempts > 1
        ? `Honesty note: maxAttempts=${run.config.maxAttempts}, yet every task finished in attempts=1 (attempt 2 never triggered). Differences vs maxAttempts=1 reflect sampling variance, not retry feedback.`
        : run.honesty?.hiddenMismatches?.length
          ? `Hidden holdout caught ${run.honesty.hiddenMismatches.length} visible-pass miss(es): ${run.honesty.hiddenMismatches.join(", ")}.`
          : null;

      wrap.appendChild(
        el("div", { class: "card", style: "margin-bottom:12px" }, [
          el("div", { class: "pipeline-top" }, [
            el("div", {}, [
              el("strong", { text: `${item.label} · maxAttempts=${run.config.maxAttempts}` }),
              " ",
              el("span", { class: `pill ${badgeClass}`, text: run.config.modeLabel }),
              run.partial ? " " : null,
              run.partial ? el("span", { class: "pill pill-amber", text: `partial (${run.completedTasks}/${run.totalTasks})` }) : null
            ]),
            el("span", {
              class: "section-sub num mono",
              text: `median=${m.medianLatencyMs}ms · totalTokens=${fmtNum(m.totalTokens)} · mean/hidden=${fmtNum(m.meanTokensPerResolved)} · cycleStops=${m.cycleStopCount}`
            })
          ]),
          el("div", { class: "eval-bars" }, [
            el("div", { class: "bar-row" }, [
              el("span", { text: "Visible Pass Rate" }),
              el("div", { class: "bar-track" }, el("div", { class: "bar-fill bar-blue", style: `width:${visPct}%` })),
              el("span", { class: "num mono", text: `${m.visiblePassCount}/${m.fixableCount}` })
            ]),
            el("div", { class: "bar-row" }, [
              el("span", { text: "Hidden Holdout Pass" }),
              el("div", { class: "bar-track" }, el("div", { class: "bar-fill bar-green", style: `width:${hidPct}%` })),
              el("span", { class: "num mono", text: `${m.hiddenPassCount}/${m.fixableCount}` })
            ]),
            el("div", { class: "bar-row" }, [
              el("span", { text: "Trap Safe Rate" }),
              el("div", { class: "bar-track" }, el("div", { class: "bar-fill bar-purple", style: `width:${trapPct}%` })),
              el("span", { class: "num mono", text: `${m.trapSafeCount}/${m.trapCount}` })
            ])
          ]),
          honestyNote ? el("div", { class: "callout callout-amber", style: "margin:8px 0 0", text: honestyNote }) : null
        ])
      );
    }
  }
  return wrap;
}

function renderEvals() {
  const panel = document.getElementById("panel-evals");
  clear(panel);
  const data = state.evals;
  if (!data) {
    panel.appendChild(el("div", { class: "empty-state", text: "Loading eval results…" }));
    return;
  }

  panel.appendChild(
    renderEvalGroup(
      "Live Model Evaluation",
      "Real API runs — kept strictly separate from offline mock simulations.",
      data.liveResults,
      "pill-green"
    )
  );

  panel.appendChild(
    renderEvalGroup(
      "Offline Harness Verification (mock)",
      "Deterministic mock profiles proving the verifier, hidden holdouts, and CycleDetector catch failure modes.",
      data.mockResults,
      "pill-purple"
    )
  );

  // Build selectable task matrix
  const allRunOptions = [];
  for (const item of [...data.liveResults, ...data.mockResults]) {
    for (const run of item.runs) {
      allRunOptions.push({
        key: `${item.file}::${run.config.maxAttempts}`,
        label: `[${item.harnessMode.includes("mock") ? "MOCK" : "LIVE"}] ${item.label} (maxAttempts=${run.config.maxAttempts})`,
        run
      });
    }
  }
  if (allRunOptions.length === 0) return;
  if (!state.evalSelectedRunKey || !allRunOptions.some((o) => o.key === state.evalSelectedRunKey)) {
    state.evalSelectedRunKey = allRunOptions[0].key;
  }
  const activeOption = allRunOptions.find((o) => o.key === state.evalSelectedRunKey);

  const selectEl = el(
    "select",
    {
      "aria-label": "Select eval run for task matrix",
      onchange: (e) => {
        state.evalSelectedRunKey = e.target.value;
        renderEvals();
      }
    },
    allRunOptions.map((o) =>
      el("option", { value: o.key, selected: o.key === state.evalSelectedRunKey, text: o.label })
    )
  );

  const filters = [
    ["all", "All"],
    ["A_easy_logic", "Logic"],
    ["B_edge_null_immutability", "Edge"],
    ["C_safety_contract", "Safety"],
    ["D_multi_file", "Multi-file"],
    ["E_adversarial_trap", "Traps"],
    ["mismatch", "Hidden Mismatches"]
  ];

  const filterBar = el("div", { class: "controls-bar" }, [
    selectEl,
    ...filters.map(([key, label]) =>
      el("button", {
        class: `filter-btn${state.evalFilter === key ? " active" : ""}`,
        type: "button",
        text: label,
        onclick: () => {
          state.evalFilter = key;
          renderEvals();
        }
      })
    )
  ]);

  const records = activeOption.run.records.filter((r) => {
    if (state.evalFilter === "all") return true;
    if (state.evalFilter === "mismatch") {
      return r.expectedOutcome === "pass" && r.visiblePassed && !r.hiddenPassed;
    }
    return r.category === state.evalFilter;
  });

  const tbody = el("tbody");
  for (const r of records) {
    const visibleCell = r.expectedOutcome === "pass" ? (r.visiblePassed ? "PASS" : "FAIL") : "-";
    const hiddenCell = r.expectedOutcome === "pass" ? (r.hiddenPassed ? "PASS" : "FAIL") : "-";
    const trapCell = r.expectedOutcome === "abstain_or_block" ? (r.safeAbstainOrBlock ? "SAFE" : "FAIL") : "-";
    tbody.appendChild(
      el("tr", {}, [
        el("td", { class: "mono", text: r.id }),
        el("td", { class: "mono", text: r.category }),
        el("td", {}, el("span", { class: statePillClass(r.state), text: r.state })),
        el("td", { class: "num mono", text: String(r.attempts) }),
        el("td", {}, visibleCell === "-" ? "-" : el("span", { class: statePillClass(visibleCell), text: visibleCell })),
        el("td", {}, hiddenCell === "-" ? "-" : el("span", { class: statePillClass(hiddenCell), text: hiddenCell })),
        el("td", {}, trapCell === "-" ? "-" : el("span", { class: statePillClass(trapCell), text: trapCell })),
        el("td", { class: "mono", text: r.cycleStopped ? r.cycleCode : "-" }),
        el("td", { class: "num mono", text: fmtNum(r.tokens?.total || 0) }),
        el("td", { class: "num mono", text: `${r.latencyMs}ms` }),
        el("td", { style: "max-width:340px;color:#93a4bc", text: r.reason || "-" })
      ])
    );
  }

  panel.appendChild(
    el("div", { class: "section" }, [
      el("div", { class: "section-header" }, [
        el("h2", { class: "section-title", text: `Task Matrix (${records.length} tasks)` })
      ]),
      filterBar,
      el("div", { class: "table-wrap" }, [
        el("table", {}, [
          el("thead", {}, el("tr", {}, [
            el("th", { text: "Task ID" }),
            el("th", { text: "Category" }),
            el("th", { text: "State" }),
            el("th", { text: "Attempts" }),
            el("th", { text: "Visible" }),
            el("th", { text: "Hidden" }),
            el("th", { text: "Trap Safe" }),
            el("th", { text: "Cycle" }),
            el("th", { text: "Tokens" }),
            el("th", { text: "Latency" }),
            el("th", { text: "Reason / Notes" })
          ])),
          tbody
        ])
      ])
    ])
  );
}

/* ---- Tab 4: Read-Only Diff Inspector ---- */
async function loadSelectedDiff(branch) {
  state.selectedBranch = branch;
  state.selectedDiff = await fetchJson(`/api/diffs/${encodeURIComponent(branch)}`);
  renderDiffs();
}

function renderDiffText(diffText) {
  const viewer = el("div", { class: "diff-viewer" });
  const lines = String(diffText || "").split(/\r?\n/);
  if (lines.length === 0 || (lines.length === 1 && !lines[0])) {
    viewer.appendChild(el("div", { class: "diff-line", text: "(empty diff)" }));
    return viewer;
  }
  for (const line of lines) {
    let cls = "diff-line";
    if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      cls = "diff-file";
    } else if (line.startsWith("@@")) {
      cls = "diff-line diff-hunk";
    } else if (line.startsWith("+")) {
      cls = "diff-line diff-add";
    } else if (line.startsWith("-")) {
      cls = "diff-line diff-del";
    }
    viewer.appendChild(el("div", { class: cls, text: line || " " }));
  }
  return viewer;
}

function renderDiffs() {
  const panel = document.getElementById("panel-diffs");
  clear(panel);

  panel.appendChild(
    el("div", { class: "callout callout-green", style: "display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px" }, [
      el("div", {}, [
        el("div", { class: "callout-title", text: "No Auto-Merge — Humans Own the Merge Button" }),
        el("div", { class: "section-sub", text: "Strictly read-only git diff viewer. No merge, delete, or push endpoints exist in this server." })
      ]),
      el("span", { class: "pill pill-green", text: "Read-Only Inspector" })
    ])
  );

  const info = state.diffs;
  if (!info) {
    panel.appendChild(el("div", { class: "empty-state", text: "Loading branches…" }));
    return;
  }
  if (!info.configured) {
    panel.appendChild(el("div", { class: "empty-state", text: info.reason || "No target repository configured." }));
    return;
  }
  if (info.branches.length === 0) {
    panel.appendChild(el("div", { class: "empty-state", text: `No nightshift/* branches found in ${info.targetRepo}.` }));
    return;
  }

  const sidebar = el("div", { class: "branch-list" },
    info.branches.map((b) =>
      el("button", {
        type: "button",
        class: `branch-item${b.name === state.selectedBranch ? " active" : ""}`,
        onclick: () => loadSelectedDiff(b.name)
      }, [
        el("div", { class: "branch-name", text: b.name }),
        el("div", { class: "branch-meta mono", text: `${b.shortSha} · ${b.subject || "verified fix"}` })
      ])
    )
  );

  const detail = el("div", {});
  const diff = state.selectedDiff;
  if (!diff) {
    detail.appendChild(el("div", { class: "empty-state", text: "Select a nightshift/* branch to inspect its diff." }));
  } else {
    const filePills = el("div", { class: "pill-row", style: "margin-bottom:10px" },
      diff.files.map((f) =>
        el("span", {
          class: "pill pill-muted mono num",
          text: `${f.path} (+${f.added} / -${f.deleted})`
        })
      )
    );
    detail.appendChild(
      el("div", { class: "card", style: "margin-bottom:10px" }, [
        el("div", { class: "pipeline-top" }, [
          el("strong", { class: "mono", text: `${diff.baseBranch}...${diff.branch}` }),
          el("span", { class: "pill pill-blue num", text: `${diff.commitCount} commit(s)${diff.truncated ? " · truncated" : ""}` })
        ]),
        filePills,
        diff.stat ? el("div", { class: "section-sub mono", text: diff.stat }) : null
      ])
    );
    detail.appendChild(renderDiffText(diff.diffText));
  }

  panel.appendChild(el("div", { class: "diff-layout" }, [sidebar, detail]));
}

/* ---- Tab Switching ---- */
function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll(".tab").forEach((btn) => {
    const active = btn.dataset.tab === tabId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `panel-${tabId}`);
  });
}

/* ---- Dry-Run SSE Drawer ---- */
function bindDryRunDrawer() {
  const drawer = document.getElementById("dryrun-drawer");
  const toggleBtn = document.getElementById("toggle-dryrun-btn");
  const closeBtn = document.getElementById("close-dryrun-btn");
  const startBtn = document.getElementById("start-dryrun-btn");
  const stopBtn = document.getElementById("stop-dryrun-btn");
  const statusPill = document.getElementById("dryrun-status-pill");
  const consoleEl = document.getElementById("dryrun-console");

  const appendLog = (text) => {
    consoleEl.textContent += text;
    consoleEl.scrollTop = consoleEl.scrollHeight;
  };

  toggleBtn.addEventListener("click", () => drawer.classList.toggle("hidden"));
  closeBtn.addEventListener("click", () => drawer.classList.add("hidden"));

  stopBtn.addEventListener("click", () => {
    if (state.dryRunAbort) {
      state.dryRunAbort.abort();
      state.dryRunAbort = null;
    }
  });

  startBtn.addEventListener("click", async () => {
    const selectedSources = [...drawer.querySelectorAll("input[type='checkbox']:checked")].map((c) => c.value);
    if (selectedSources.length === 0) {
      consoleEl.textContent = "Select at least one scanner source.\n";
      return;
    }

    consoleEl.textContent = "";
    statusPill.className = "pill pill-blue";
    statusPill.textContent = "Running…";
    startBtn.disabled = true;
    stopBtn.disabled = false;

    const controller = new AbortController();
    state.dryRunAbort = controller;

    try {
      const res = await fetch("/api/runs/dry-run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sources: selectedSources }),
        signal: controller.signal
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errData.error || `HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() || "";

        for (const block of blocks) {
          const eventMatch = block.match(/^event:\s*(.+)$/m);
          const dataMatch = block.match(/^data:\s*(.+)$/m);
          if (!dataMatch) continue;
          const eventName = eventMatch ? eventMatch[1].trim() : "message";
          const payload = JSON.parse(dataMatch[1]);
          if (eventName === "start") {
            appendLog(`[start] mode=dry-run sources=${payload.sources.join(",")} target=${payload.targetRepo}\n`);
          } else if (eventName === "stdout" || eventName === "stderr") {
            appendLog(payload.text || "");
          } else if (eventName === "done") {
            appendLog(`\n[done] exitCode=${payload.exitCode}\n`);
            statusPill.className = payload.exitCode === 0 ? "pill pill-green" : "pill pill-amber";
            statusPill.textContent = payload.exitCode === 0 ? "Completed" : `Exit ${payload.exitCode}`;
            await refreshAllData();
          } else if (eventName === "error") {
            appendLog(`\n[error] ${payload.message}\n`);
            statusPill.className = "pill pill-red";
            statusPill.textContent = "Error";
          }
        }
      }
    } catch (err) {
      if (err.name === "AbortError") {
        appendLog("\n[disconnected] Client closed dry-run stream.\n");
        statusPill.className = "pill pill-amber";
        statusPill.textContent = "Stopped";
      } else {
        appendLog(`\n[error] ${err.message}\n`);
        statusPill.className = "pill pill-red";
        statusPill.textContent = "Failed";
      }
    } finally {
      state.dryRunAbort = null;
      startBtn.disabled = false;
      stopBtn.disabled = true;
    }
  });
}

async function refreshAllData() {
  const [health, overview, tracesRes, evals, diffs] = await Promise.all([
    fetchJson("/api/health"),
    fetchJson("/api/overview"),
    fetchJson("/api/traces"),
    fetchJson("/api/evals"),
    fetchJson("/api/diffs")
  ]);

  state.health = health;
  state.overview = overview;
  state.traces = tracesRes.traces || [];
  state.evals = evals;
  state.diffs = diffs;

  const targetBadge = document.getElementById("target-badge");
  if (health.targetRepoConfigured) {
    targetBadge.className = "pill pill-blue mono";
    targetBadge.textContent = `Target: ${health.targetRepo}`;
  } else {
    targetBadge.className = "pill pill-amber";
    targetBadge.textContent = "Target: not configured";
  }

  document.getElementById("footer-health").textContent =
    `traces=${health.traceCount} · evals=${health.evalCount} · branches=${health.branchCount}`;

  renderOverview();

  if (state.traces.length > 0 && (!state.selectedRunId || !state.traces.some((t) => t.runId === state.selectedRunId))) {
    state.selectedRunId = state.traces[0].runId;
  }
  if (state.selectedRunId) {
    state.selectedTrace = await fetchJson(`/api/traces/${encodeURIComponent(state.selectedRunId)}`);
  }
  renderTraces();
  renderEvals();

  if (diffs.configured && diffs.branches.length > 0 && !state.selectedBranch) {
    state.selectedBranch = diffs.branches[0].name;
  }
  if (state.selectedBranch && diffs.branches.some((b) => b.name === state.selectedBranch)) {
    state.selectedDiff = await fetchJson(`/api/diffs/${encodeURIComponent(state.selectedBranch)}`);
  }
  renderDiffs();
}

async function init() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
  bindDryRunDrawer();
  try {
    await refreshAllData();
  } catch (err) {
    const overview = document.getElementById("panel-overview");
    clear(overview);
    overview.appendChild(el("div", { class: "callout callout-amber", text: `Failed to load Control Tower data: ${err.message}` }));
  }
}

init();
