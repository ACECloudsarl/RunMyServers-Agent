'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

const statsQuery = `
SELECT json_build_object(
    'version', current_setting('server_version'),
    'inRecovery', pg_is_in_recovery(),
    'uptimeSeconds', extract(epoch from (now() - pg_postmaster_start_time()))::bigint,
    'maxConnections', current_setting('max_connections')::integer,
    'connections', count(*),
    'activeConnections', count(*) FILTER (WHERE state = 'active'),
    'databases', (
        SELECT COALESCE(json_agg(json_build_object(
            'name', stats.datname,
            'connections', greatest(stats.numbackends - (stats.datname = current_database())::integer, 0),
            'deadlocks', stats.deadlocks
        ) ORDER BY stats.datname), '[]'::json)
        FROM pg_stat_database AS stats
        JOIN pg_database AS db ON db.oid = stats.datid
        WHERE NOT db.datistemplate
    )
)
FROM pg_stat_activity
WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`;

function parseClusters(output) {
    return output.trim().split('\n').flatMap(line => {
        const [version, name, port, status, owner] = line.trim().split(/\s+/);
        if (!owner || !/^\d+(?:\.\d+)?$/.test(version) || !/^\d+$/.test(port)) return [];
        return [{ version, name, port: Number(port), status: status.split(',')[0], owner }];
    });
}

async function postgresqlReport(run = exec) {
    const options = { timeout: 1000, maxBuffer: 256 * 1024 };
    let clusters;
    try {
        const { stdout } = await run('/usr/bin/pg_lsclusters', ['--no-header'], options);
        clusters = parseClusters(stdout);
    } catch (error) {
        const message = error.code === 'ENOENT'
            ? 'PostgreSQL cluster tools are unavailable.'
            : 'Could not list local PostgreSQL clusters.';
        return { postgresql: { status: 'unavailable', message, clusters: [] } };
    }

    const report = await Promise.all(clusters.map(async ({ owner, ...cluster }) => {
        if (cluster.status !== 'online') return cluster;
        try {
            const { stdout } = await run('/usr/sbin/runuser', [
                '--user=' + owner, '--', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin',
                'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=1500 -c lock_timeout=500',
                'PGCONNECT_TIMEOUT=2', 'PGAPPNAME=aisystem-monitor', 'PGPASSFILE=/dev/null/pgpass',
                '/usr/bin/psql', '--no-psqlrc', '--no-password', '--no-align', '--tuples-only',
                '--set=ON_ERROR_STOP=1', '--host=/var/run/postgresql', '--port=' + cluster.port,
                '--username=' + owner, '--dbname=postgres', '--command=' + statsQuery,
            ], { ...options, timeout: 3000 });
            return { ...cluster, stats: JSON.parse(stdout) };
        } catch {
            return { ...cluster, message: 'Could not read statistics over the local PostgreSQL socket.' };
        }
    }));
    return { postgresql: { status: report.length ? 'available' : 'no-clusters', clusters: report } };
}

if (require.main === module) postgresqlReport().then(data => console.log(JSON.stringify(data)));
module.exports = { postgresqlReport };
