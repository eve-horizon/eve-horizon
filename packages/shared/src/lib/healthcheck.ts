/**
 * Health checks that need no program.
 *
 * A manifest's `healthcheck.test` is a command, as in Docker. Kubernetes can
 * ask over HTTP itself, which costs next to nothing; a command is a new
 * process in the container, twice in every interval (readiness and liveness).
 * So a check that only asks its own service over HTTP is read as an HTTP probe.
 */
import type { Healthcheck, Service } from '../schemas/manifest.js';

export interface HttpHealthcheck {
  scheme: 'HTTP' | 'HTTPS';
  port: number;
  path: string;
  /** The host the command would have named, for an app that answers only to names it knows. */
  host: string;
}

const LOOPBACK_URL = /(https?):\/\/(localhost|127\.0\.0\.1):(\d+)(\/[^\s'"`;|&<>()$]*)?/i;

/** `curl <flags> http://localhost:<port>/<path>`, wherever it stands in the command. */
const CURL_LOCALHOST = /curl\s+(?:[-]+\w+\s+)*(https?):\/\/(localhost):(\d+)(\/[^\s]*)?/i;

/** Flags that change nothing about what is asked, or what counts as an answer. With and without a value. */
const CURL_FLAGS = /^(-[fsSLk]+|--fail|--silent|--show-error|--location|--insecure)$/;
const CURL_VALUE_FLAGS = /^(-o|-m|--output|--max-time|--connect-timeout)$/;
const WGET_FLAGS = /^(-q|-nv|-qO-|-qO|--quiet|--no-verbose|--spider|--no-check-certificate|-O-|-O\/dev\/null|--output-document=\S+|--tries=\d+|--timeout=\d+|-t\d+|-T\d+)$/;
const WGET_VALUE_FLAGS = /^(-O|-t|-T|-qO|--output-document|--tries|--timeout)$/;

/** What people write after the command, and what Docker needs no less: `|| exit 1`, and its output thrown away. */
const TAIL = /(\s+(\|\|\s*exit\s+1|\d?>\s*\/dev\/null|2>&1))*\s*$/;

/** The ports that a service's `ports` say its container listens on. */
export function containerPorts(ports: Array<string | number> | undefined): number[] {
  if (!Array.isArray(ports)) return [];
  return ports
    .map((entry) => (typeof entry === 'number' ? entry : parseInt(String(entry).trim().split(':').pop() ?? '', 10)))
    .filter((port) => Number.isFinite(port));
}

function commandText(healthcheck: Healthcheck | undefined): string | null {
  if (!healthcheck?.test) return null;
  const [type, ...args] = Array.isArray(healthcheck.test) ? healthcheck.test : ['CMD-SHELL', healthcheck.test];
  return type === 'CMD' || type === 'CMD-SHELL' ? args.join(' ').trim() : null;
}

function parseUrl(match: RegExpMatchArray | null): HttpHealthcheck | null {
  if (!match) return null;
  return {
    scheme: match[1].toUpperCase() as 'HTTP' | 'HTTPS',
    port: parseInt(match[3], 10),
    path: match[4] || '/',
    host: `${match[2].toLowerCase()}:${match[3]}`,
  };
}

/** The one loopback URL that a whole `curl` or `wget` command asks, if the command does nothing else. */
function soleRequest(command: string): HttpHealthcheck | null {
  const words = command.replace(TAIL, '').split(/\s+/);
  const program = words.shift()?.split('/').pop();
  if (program !== 'curl' && program !== 'wget') return null;
  const [flags, valueFlags] = program === 'curl' ? [CURL_FLAGS, CURL_VALUE_FLAGS] : [WGET_FLAGS, WGET_VALUE_FLAGS];

  // Without it curl is content with an answer of 500, and a probe is not.
  if (program === 'curl' && !words.some((word) => /^(-[sSLk]*f[fsSLk]*|--fail)$/.test(word))) return null;

  let url: string | null = null;
  while (words.length > 0) {
    const word = words.shift()!;
    if (valueFlags.test(word)) {
      if (words.shift() === undefined) return null;
    } else if (!flags.test(word)) {
      if (url !== null) return null;
      url = word;
    }
  }
  return parseUrl(url?.match(new RegExp(`^${LOOPBACK_URL.source}$`, 'i')) ?? null);
}

/**
 * The HTTP probe that a health check comes to, or null if it has to be run.
 *
 * `curl` on `localhost` is always one. So is a `curl` or `wget` of
 * `127.0.0.1`, or a `wget` of `localhost`, that does nothing else, fails on an
 * answer of 400 or more, and asks one of the service's `ports`: the probe comes from outside the container, and a port
 * that is not among those may be open on the loopback address alone.
 */
export function httpHealthcheck(service: Pick<Service, 'healthcheck' | 'ports'>): HttpHealthcheck | null {
  const command = commandText(service.healthcheck);
  if (!command) return null;

  const curl = parseUrl(command.match(CURL_LOCALHOST));
  if (curl) return curl;

  const request = soleRequest(command);
  return request && containerPorts(service.ports).includes(request.port) ? request : null;
}

/** The loopback URL in a health check that is run as a program all the same, if it has one. */
export function healthcheckRunsForUrl(service: Pick<Service, 'healthcheck' | 'ports'>): string | null {
  if (httpHealthcheck(service)) return null;
  const url = commandText(service.healthcheck)?.match(LOOPBACK_URL);
  return url ? url[0] : null;
}
