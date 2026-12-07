const fs = require('node:fs/promises');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const executeFile = promisify(execFile);
const logFilePath = process.env.UPROCK_LOG_FILE || '/data/.local/share/UpRock/logs/daemon.log';
const listenAddress = process.env.HEALTH_BIND_ADDRESS || '0.0.0.0';
const listenPort = Number.parseInt(process.env.HEALTH_PORT || '9876', 10);
const maximumLogBytes = 2 * 1024 * 1024;
const logLookbackSeconds = 4 * 60 * 60;
const browserFreshnessLimitSeconds = 90 * 60;
const severityNames = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
const cgroupRootPath = '/sys/fs/cgroup';
const cgroupMetricNames = [
  'memory.current',
  'memory.peak',
  'memory.max',
  'memory.events',
  'cpu.max',
  'cpu.stat',
];

function classifyEvent(eventMessage) {
  const knownEventNames = [
    ['browser verification succeeded', 'browserVerificationSucceeded'],
    ['browser verification failed', 'browserVerificationFailed'],
    ['work available', 'workAvailable'],
    ['no assignment received', 'noAssignmentReceived'],
    ['starting speed test', 'speedTestStarted'],
    ['finished speed test', 'speedTestFinished'],
    ['speed test sent', 'speedTestSent'],
    ['scoring succeeded', 'scoringSucceeded'],
    ['starting olostep websocket', 'websocketManagerStarted'],
    ['olostep websocket manager started', 'websocketManagerStarted'],
    ['olostep websocket connected', 'websocketConnected'],
    ['olostep websocket disconnected', 'websocketDisconnected'],
    ['olostep websocket read failed', 'websocketReadFailed'],
    ['auto login done', 'autoLoginCompleted'],
    ['fetched geoinfo', 'geoinfoFetched'],
  ];

  const knownEvent = knownEventNames.find(([messageFragment]) => eventMessage.includes(messageFragment));
  return knownEvent?.[1] || null;
}

function determineHealthChecks(daemon, browser) {
  const checks = {
    daemon: daemon.running ? 'ok' : 'failed',
    authentication: daemon.authenticated ? 'ok' : 'failed',
    earning: daemon.earningEnabled ? 'ok' : 'disabled',
    browser: 'unknown',
  };

  if (browser?.state === 'faulty') {
    checks.browser = 'failed';
  } else if (browser?.state === 'functional') {
    checks.browser = Number.isFinite(browser.ageSeconds)
      && browser.ageSeconds <= browserFreshnessLimitSeconds
      ? 'ok'
      : 'stale';
  }

  return {
    status: Object.values(checks).every((checkStatus) => checkStatus === 'ok') ? 'ok' : 'degraded',
    checks,
  };
}

function parseLogReport(logContents, windowOptions = {}) {
  const windowEndMilliseconds = windowOptions.endTime instanceof Date
    ? windowOptions.endTime.getTime()
    : Date.parse(windowOptions.endTime);
  const windowStartMilliseconds = Number.isFinite(windowEndMilliseconds)
    && Number.isFinite(windowOptions.lookbackSeconds)
    ? windowEndMilliseconds - windowOptions.lookbackSeconds * 1000
    : null;
  const logLines = logContents.split(/\r?\n/).filter(Boolean);
  const report = {
    browser: null,
    work: null,
    earning: null,
    speed: null,
    connection: null,
    websocket: null,
    activity: {
      workAvailable: { count: 0, lastAt: null },
      noAssignmentReceived: { count: 0, lastAt: null },
    },
    logs: {
      parsedLines: 0,
      warningCount: 0,
      errorCount: 0,
      lastEventAt: null,
      windowSeconds: Number.isFinite(windowOptions.lookbackSeconds)
        ? windowOptions.lookbackSeconds
        : null,
      severityCounts: Object.fromEntries(severityNames.map((severityName) => [severityName, 0])),
      eventCounts: {},
      events: {},
      recentIssues: [],
    },
  };
  const websocketLogEvents = [];

  for (const logLine of logLines) {
    const logMatch = logLine.match(/^(\S+)\s+(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\s+([^\s]+)\s+([^\t]+?)(?:\s+(\{.*\}))?$/);
    if (!logMatch) {
      continue;
    }

    const [, eventTimestamp, severity, logSource, eventMessage, structuredFields] = logMatch;
    let eventFields = {};
    if (structuredFields) {
      try {
        eventFields = JSON.parse(structuredFields);
      } catch {
        eventFields = {};
      }
    }

    const eventTimeMilliseconds = Date.parse(eventTimestamp);
    const includeInWindow = windowStartMilliseconds === null
      || (eventTimeMilliseconds >= windowStartMilliseconds
        && eventTimeMilliseconds <= windowEndMilliseconds);
    if (includeInWindow) {
      report.logs.parsedLines += 1;
      if (!report.logs.lastEventAt || Date.parse(eventTimestamp) >= Date.parse(report.logs.lastEventAt)) {
        report.logs.lastEventAt = eventTimestamp;
      }
      report.logs.severityCounts[severity] = (report.logs.severityCounts[severity] || 0) + 1;
      if (severity === 'WARN') {
        report.logs.warningCount += 1;
      }
      if (severity === 'ERROR' || severity === 'FATAL') {
        report.logs.errorCount += 1;
      }

      const eventName = classifyEvent(eventMessage);
      if (eventName) {
        report.logs.eventCounts[eventName] = (report.logs.eventCounts[eventName] || 0) + 1;
        const eventSummary = report.logs.events[eventName] || { count: 0, lastAt: null };
        eventSummary.count += 1;
        if (!eventSummary.lastAt || Date.parse(eventTimestamp) >= Date.parse(eventSummary.lastAt)) {
          eventSummary.lastAt = eventTimestamp;
        }
        report.logs.events[eventName] = eventSummary;
      }

      if (severity === 'WARN' || severity === 'ERROR' || severity === 'FATAL') {
        report.logs.recentIssues.push({
          timestamp: eventTimestamp,
          severity,
          source: logSource,
          category: eventName || 'unclassified',
          errorClass: classifyFailureCause(eventFields),
        });
        report.logs.recentIssues = report.logs.recentIssues.slice(-20);
      }
    }

    if (eventMessage.includes('browser verification succeeded')) {
      report.browser = {
        state: 'functional',
        streak: numericValue(eventFields.streak),
        checkedAt: eventTimestamp,
      };
    } else if (eventMessage.includes('browser verification failed')) {
      report.browser = {
        state: 'faulty',
        streak: numericValue(eventFields.streak),
        checkedAt: eventTimestamp,
      };
    }

    if (eventMessage === 'work available') {
      report.work = {
        pending: numericValue(eventFields.pending),
        updatedAt: eventTimestamp,
      };
    }

    if (eventMessage === 'speed test sent') {
      const earningResult = eventFields.resulted || {};
      report.earning = {
        uptPerHour: numericValue(earningResult.UPTPerHour),
        uptPerGb: numericValue(earningResult.UPTPerGB),
        updatedAt: eventTimestamp,
      };
    }

    if (eventMessage === 'finished speed test') {
      const downloadResult = eventFields.download || {};
      const uploadResult = eventFields.upload || {};
      report.speed = {
        downloadMbps: numericValue(downloadResult.Mbps),
        uploadMbps: numericValue(uploadResult.mbps),
        updatedAt: eventTimestamp,
      };
    }

    if (eventMessage.includes('olostep websocket connected')) {
      report.connection = {
        olostepWebsocket: 'connected',
        updatedAt: eventTimestamp,
      };
    } else if (eventMessage.includes('olostep websocket disconnected')) {
      report.connection = {
        olostepWebsocket: 'disconnected',
        updatedAt: eventTimestamp,
      };
    }

    if ([
      'websocketConnected',
      'websocketDisconnected',
      'websocketReadFailed',
    ].includes(classifyEvent(eventMessage))) {
      websocketLogEvents.push({
        timestamp: eventTimestamp,
        timestampMilliseconds: eventTimeMilliseconds,
        eventName: classifyEvent(eventMessage),
        includedInWindow: includeInWindow,
      });
    }
  }

  report.websocket = summarizeWebsocketEvents(websocketLogEvents);
  report.logs.recentIssues.sort((firstIssue, secondIssue) => (
    Date.parse(firstIssue.timestamp) - Date.parse(secondIssue.timestamp)
  ));
  report.activity = {
    workAvailable: report.logs.events.workAvailable || { count: 0, lastAt: null },
    noAssignmentReceived: report.logs.events.noAssignmentReceived || { count: 0, lastAt: null },
  };
  return report;
}

function summarizeWebsocketEvents(websocketLogEvents) {
  const orderedEvents = [...websocketLogEvents]
    .sort((firstEvent, secondEvent) => firstEvent.timestampMilliseconds - secondEvent.timestampMilliseconds);
  const inWindowEvents = orderedEvents.filter((websocketEvent) => websocketEvent.includedInWindow);
  const connectionEvents = orderedEvents.filter((websocketEvent) => (
    websocketEvent.eventName === 'websocketConnected'
    || websocketEvent.eventName === 'websocketDisconnected'
  ));
  const readFailures = inWindowEvents.filter((websocketEvent) => websocketEvent.eventName === 'websocketReadFailed');
  const connectedEvents = orderedEvents.filter((websocketEvent) => websocketEvent.eventName === 'websocketConnected');
  const disconnectedEvents = inWindowEvents.filter((websocketEvent) => websocketEvent.eventName === 'websocketDisconnected');
  const latestConnectionEvent = connectionEvents.at(-1);
  const latestReadFailure = readFailures.at(-1);
  const readFailureIsNewerThanConnection = latestReadFailure
    && (!latestConnectionEvent
      || latestReadFailure.timestampMilliseconds > latestConnectionEvent.timestampMilliseconds);
  const latestRecovery = latestReadFailure
    ? connectedEvents.find((connectedEvent) => (
      connectedEvent.timestampMilliseconds > latestReadFailure.timestampMilliseconds
    ))
    : null;
  const unresolvedReadFailureCount = readFailures.filter((readFailure) => !connectedEvents.some((connectedEvent) => (
    connectedEvent.timestampMilliseconds > readFailure.timestampMilliseconds
  ))).length;
  const latestRelevantEvent = orderedEvents.at(-1);

  return {
    state: readFailureIsNewerThanConnection
      ? 'readFailure'
      : latestConnectionEvent
      ? latestConnectionEvent.eventName === 'websocketConnected' ? 'connected' : 'disconnected'
      : 'unknown',
    connectedCount: inWindowEvents.filter((websocketEvent) => websocketEvent.eventName === 'websocketConnected').length,
    disconnectedCount: disconnectedEvents.length,
    readFailureCount: readFailures.length,
    unresolvedReadFailureCount,
    lastConnectedAt: connectedEvents.at(-1)?.timestamp || null,
    lastReadFailureAt: latestReadFailure?.timestamp || null,
    lastRecoveryAt: latestRecovery?.timestamp || null,
    lastRecoverySeconds: latestReadFailure && latestRecovery
      ? Math.max(0, Math.floor((latestRecovery.timestampMilliseconds - latestReadFailure.timestampMilliseconds) / 1000))
      : null,
    updatedAt: latestRelevantEvent?.timestamp || null,
  };
}

function classifyFailureCause(eventFields) {
  const errorText = typeof eventFields.error === 'string'
    ? eventFields.error.toLowerCase()
    : '';
  if (errorText.includes('deadline')) {
    return 'deadline';
  }
  if (errorText.includes('timeout') || errorText.includes('timed out')) {
    return 'timeout';
  }
  if (errorText.includes('rate limit') || errorText.includes('too many requests')) {
    return 'rateLimit';
  }
  if (errorText.includes('unauthorized') || errorText.includes('forbidden')) {
    return 'authentication';
  }
  if (errorText.includes('connection reset') || errorText.includes('connection refused')) {
    return 'connection';
  }
  if (errorText.includes('eof')) {
    return 'endOfStream';
  }
  return 'unknown';
}

function numericValue(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseNumericText(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
    return null;
  }
  const numericTextValue = Number(value.trim());
  return Number.isSafeInteger(numericTextValue) ? numericTextValue : null;
}

function parseKeyValueLines(fileContents) {
  return Object.fromEntries(
    fileContents
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/, 2))
      .filter(([name, value]) => name && value)
      .map(([name, value]) => [name, parseNumericText(value)]),
  );
}

function parseContainerResources(cgroupFiles, capturedAt = new Date()) {
  const memoryEvents = parseKeyValueLines(cgroupFiles['memory.events'] || '');
  const cpuStatistics = parseKeyValueLines(cgroupFiles['cpu.stat'] || '');
  const memoryLimitText = typeof cgroupFiles['memory.max'] === 'string'
    ? cgroupFiles['memory.max'].trim()
    : '';
  const cpuLimitParts = typeof cgroupFiles['cpu.max'] === 'string'
    ? cgroupFiles['cpu.max'].trim().split(/\s+/)
    : [];
  const cpuQuota = parseNumericText(cpuLimitParts[0]);
  const cpuPeriod = parseNumericText(cpuLimitParts[1]);
  const hasCgroupMetrics = typeof cgroupFiles['memory.current'] === 'string'
    || typeof cgroupFiles['cpu.stat'] === 'string';

  if (!hasCgroupMetrics) {
    return {
      available: false,
      version: null,
      capturedAt: capturedAt.toISOString(),
      memory: null,
      cpu: null,
    };
  }

  return {
    available: true,
    version: 2,
    capturedAt: capturedAt.toISOString(),
    memory: {
      currentBytes: parseNumericText(cgroupFiles['memory.current']),
      peakBytes: parseNumericText(cgroupFiles['memory.peak']),
      limitBytes: memoryLimitText === 'max' ? null : parseNumericText(memoryLimitText),
      limit: memoryLimitText === 'max'
        ? 'unlimited'
        : memoryLimitText
          ? 'limited'
          : 'unknown',
      highEvents: memoryEvents.high ?? null,
      maxEvents: memoryEvents.max ?? null,
      oomEvents: memoryEvents.oom ?? null,
      oomKills: memoryEvents.oom_kill ?? null,
    },
    cpu: {
      usageMicroseconds: cpuStatistics.usage_usec ?? null,
      userMicroseconds: cpuStatistics.user_usec ?? null,
      systemMicroseconds: cpuStatistics.system_usec ?? null,
      throttledMicroseconds: cpuStatistics.throttled_usec ?? null,
      throttledPeriods: cpuStatistics.nr_throttled ?? null,
      limit: cpuLimitParts[0] === 'max'
        ? 'unlimited'
        : cpuLimitParts.length > 0
          ? 'limited'
          : 'unknown',
      quotaCores: cpuQuota !== null && cpuPeriod ? cpuQuota / cpuPeriod : null,
    },
  };
}

async function readContainerResources() {
  const fileContents = await Promise.all(cgroupMetricNames.map(async (fileName) => {
    try {
      return [fileName, await fs.readFile(`${cgroupRootPath}/${fileName}`, 'utf8')];
    } catch {
      return [fileName, null];
    }
  }));
  return parseContainerResources(Object.fromEntries(fileContents));
}

function parseCliDiagnosticSummary(standardError) {
  const diagnosticLines = standardError.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const categories = new Set();
  for (const diagnosticLine of diagnosticLines) {
    const normalizedLine = diagnosticLine.toLowerCase();
    const lineCategories = [];
    if (normalizedLine.includes('ipc')) {
      lineCategories.push('ipc');
    }
    if (normalizedLine.includes('network') || normalizedLine.includes('connection')) {
      lineCategories.push('network');
    }
    if (normalizedLine.includes('timeout') || normalizedLine.includes('timed out') || normalizedLine.includes('deadline')) {
      lineCategories.push('timeout');
    }
    if (normalizedLine.includes('auth') || normalizedLine.includes('unauthorized') || normalizedLine.includes('forbidden')) {
      lineCategories.push('authentication');
    }
    if (lineCategories.length === 0) {
      lineCategories.push('other');
    }
    for (const lineCategory of lineCategories) {
      categories.add(lineCategory);
    }
  }
  return {
    verboseEnabled: true,
    stderrLineCount: diagnosticLines.length,
    categories: [...categories],
  };
}

async function readRecentLogContents() {
  let openLogFile;
  try {
    openLogFile = await fs.open(logFilePath, 'r');
    const fileInformation = await openLogFile.stat();
    const startPosition = Math.max(0, fileInformation.size - maximumLogBytes);
    const bytesToRead = fileInformation.size - startPosition;
    if (bytesToRead === 0) {
      return '';
    }

    const logBuffer = Buffer.alloc(bytesToRead);
    await openLogFile.read(logBuffer, 0, bytesToRead, startPosition);
    let logContents = logBuffer.toString('utf8');
    if (startPosition > 0) {
      const firstLineBreak = logContents.indexOf('\n');
      logContents = firstLineBreak < 0 ? '' : logContents.slice(firstLineBreak + 1);
    }
    return logContents;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return '';
    }
    throw error;
  } finally {
    await openLogFile?.close();
  }
}

async function readDaemonStatus() {
  let commandResult = { stdout: '', stderr: '' };
  try {
    commandResult = await executeFile('uprock', ['--verbose', 'daemon', 'status'], {
      timeout: 3000,
      maxBuffer: 64 * 1024,
    });
  } catch (error) {
    commandResult = {
      stdout: typeof error.stdout === 'string' ? error.stdout : '',
      stderr: typeof error.stderr === 'string' ? error.stderr : '',
    };
  }

  const { stdout, stderr } = commandResult;
  const daemonRunning = stdout.includes('UpRock daemon is running');
  const authenticationMatch = stdout.match(/^\s*Auth:\s+(logged in|not logged in)/m);
  const earningMatch = stdout.match(/^\s*Earning:\s+(enabled|disabled)(?:\s+\(([0-9.]+)\s+UPT\/hr\))?/m);
  const uptimeMatch = stdout.match(/^\s*Uptime:\s+(.+)$/m);
  const versionMatch = stdout.match(/^\s*Version:\s+(.+)$/m);

  return {
    running: daemonRunning,
    authenticated: authenticationMatch?.[1] === 'logged in',
    earningEnabled: earningMatch?.[1] === 'enabled',
    earningRateUptPerHour: earningMatch?.[2] ? Number(earningMatch[2]) : null,
    uptime: uptimeMatch?.[1]?.trim() || null,
    version: versionMatch?.[1]?.trim() || null,
    diagnostics: parseCliDiagnosticSummary(stderr),
  };
}

async function buildHealthReport() {
  const [logContents, daemon, resources] = await Promise.all([
    readRecentLogContents(),
    readDaemonStatus(),
    readContainerResources(),
  ]);
  const reportTime = new Date();
  const logReport = parseLogReport(logContents, {
    endTime: reportTime,
    lookbackSeconds: logLookbackSeconds,
  });
  const browser = addMetricAge(logReport.browser, reportTime);
  const healthChecks = determineHealthChecks(daemon, browser);
  if (browser) {
    browser.freshness = healthChecks.checks.browser === 'ok' ? 'fresh' : healthChecks.checks.browser;
  }

  return {
    status: healthChecks.status,
    checkedAt: reportTime.toISOString(),
    checks: healthChecks.checks,
    daemon,
    browser,
    work: addMetricAge(logReport.work, reportTime),
    earning: addMetricAge(logReport.earning, reportTime),
    speed: addMetricAge(logReport.speed, reportTime),
    connection: addMetricAge(logReport.connection, reportTime),
    websocket: addMetricAge(logReport.websocket, reportTime),
    activity: logReport.activity,
    resources,
    logs: {
      ...logReport.logs,
      windowMaxBytes: maximumLogBytes,
    },
  };
}

function addMetricAge(metric, reportTime) {
  if (!metric) {
    return null;
  }

  const metricTimeValue = metric.checkedAt || metric.updatedAt;
  const metricTimeMilliseconds = Date.parse(metricTimeValue);
  return {
    ...metric,
    ageSeconds: Number.isFinite(metricTimeMilliseconds)
      ? Math.max(0, Math.floor((reportTime.getTime() - metricTimeMilliseconds) / 1000))
      : null,
  };
}

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(`${JSON.stringify(body, null, 2)}\n`);
}

function createHealthServer(reportBuilder = buildHealthReport) {
  return http.createServer(async (request, response) => {
    const requestPath = (request.url || '/').split('?', 1)[0];
    if (request.method !== 'GET' || requestPath !== '/health') {
      sendJson(response, 404, { error: 'not found', path: '/health' });
      return;
    }

    try {
      const healthReport = await reportBuilder();
      sendJson(response, healthReport.status === 'ok' ? 200 : 503, healthReport);
    } catch {
      sendJson(response, 500, {
        status: 'error',
        checkedAt: new Date().toISOString(),
        error: 'health report could not be generated',
      });
    }
  });
}

if (require.main === module) {
  const healthServer = createHealthServer();
  healthServer.listen(listenPort, listenAddress, () => {
    console.log(`UpRock health endpoint listening on ${listenAddress}:${listenPort}/health`);
  });
  healthServer.on('error', (error) => {
    console.error(`Health server failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  buildHealthReport,
  createHealthServer,
  determineHealthChecks,
  parseCliDiagnosticSummary,
  parseContainerResources,
  parseLogReport,
};
