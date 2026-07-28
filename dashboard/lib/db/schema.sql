-- dashboard/lib/db/schema.sql
-- Regenerated from production DB (skynet-postgres) on 2026-05-29
-- Covers all migrations 001–015 applied directly to the live DB.
-- Migration 016 (drop duplicate dead columns) removes epoch_number,
-- round_number from node_metrics and rule_type from alert_rules.
-- db:init uses this file; idempotent via IF NOT EXISTS guards.
--

--
-- PostgreSQL database dump
--


-- Dumped from database version 16.14
-- Dumped by pg_dump version 16.14

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: skynet; Type: SCHEMA; Schema: -; Owner: skynet
--

CREATE SCHEMA IF NOT EXISTS skynet;


ALTER SCHEMA skynet OWNER TO skynet;

--
-- Name: cleanup_old_metrics(); Type: FUNCTION; Schema: skynet; Owner: skynet
--

CREATE FUNCTION skynet.cleanup_old_metrics() RETURNS TABLE(metrics_deleted bigint, peers_deleted bigint, incidents_archived bigint)
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_metrics_deleted BIGINT;
  v_peers_deleted BIGINT;
  v_incidents_archived BIGINT;
BEGIN
  -- Delete metrics older than 90 days
  DELETE FROM skynet.node_metrics
  WHERE collected_at < NOW() - INTERVAL '90 days';
  GET DIAGNOSTICS v_metrics_deleted = ROW_COUNT;
  
  -- Delete peer snapshots older than 30 days
  DELETE FROM skynet.peer_snapshots
  WHERE collected_at < NOW() - INTERVAL '30 days';
  GET DIAGNOSTICS v_peers_deleted = ROW_COUNT;
  
  -- Archive old incidents (mark as archived instead of delete)
  UPDATE skynet.incidents
  SET status = 'archived'
  WHERE status != 'archived'
    AND created_at < NOW() - INTERVAL '180 days';
  GET DIAGNOSTICS v_incidents_archived = ROW_COUNT;
  
  -- Vacuum to reclaim space
  VACUUM ANALYZE skynet.node_metrics;
  VACUUM ANALYZE skynet.peer_snapshots;
  
  RETURN QUERY SELECT v_metrics_deleted, v_peers_deleted, v_incidents_archived;
END;
$$;


ALTER FUNCTION skynet.cleanup_old_metrics() OWNER TO skynet;

--
-- Name: FUNCTION cleanup_old_metrics(); Type: COMMENT; Schema: skynet; Owner: skynet
--

COMMENT ON FUNCTION skynet.cleanup_old_metrics() IS 'Cleanup function for data retention policy: 
- Metrics: 90 days
- Peer snapshots: 30 days  
- Incidents: 180 days (archived)
Run daily via cron or pg_cron';


--
-- Name: update_updated_at_column(); Type: FUNCTION; Schema: skynet; Owner: skynet
--

CREATE FUNCTION skynet.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;


ALTER FUNCTION skynet.update_updated_at_column() OWNER TO skynet;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: alert_channels; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.alert_channels (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(100) NOT NULL,
    channel_type character varying(20) NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT alert_channels_channel_type_check CHECK (((channel_type)::text = ANY ((ARRAY['telegram'::character varying, 'email'::character varying, 'webhook'::character varying])::text[])))
);


ALTER TABLE skynet.alert_channels OWNER TO skynet;

--
-- Name: alert_history; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.alert_history (
    id bigint NOT NULL,
    rule_id uuid,
    node_id uuid,
    channel_id uuid,
    severity character varying(10) NOT NULL,
    title character varying(200) NOT NULL,
    message text,
    status character varying(20) DEFAULT 'firing'::character varying,
    fired_at timestamp with time zone DEFAULT now(),
    acknowledged_at timestamp with time zone,
    resolved_at timestamp with time zone,
    acknowledged_by character varying(100),
    metadata jsonb DEFAULT '{}'::jsonb,
    CONSTRAINT alert_history_status_check CHECK (((status)::text = ANY ((ARRAY['firing'::character varying, 'acknowledged'::character varying, 'resolved'::character varying])::text[])))
);


ALTER TABLE skynet.alert_history OWNER TO skynet;

--
-- Name: alert_history_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.alert_history_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.alert_history_id_seq OWNER TO skynet;

--
-- Name: alert_history_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.alert_history_id_seq OWNED BY skynet.alert_history.id;


--
-- Name: alert_rule_channels; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.alert_rule_channels (
    rule_id uuid NOT NULL,
    channel_id uuid NOT NULL
);


ALTER TABLE skynet.alert_rule_channels OWNER TO skynet;

--
-- Name: alert_rules; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.alert_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(100) NOT NULL,
    description text,
    node_id uuid,
    condition_type character varying(50) NOT NULL,
    threshold_value numeric(10,2) NOT NULL,
    duration_minutes integer DEFAULT 5,
    severity character varying(10) DEFAULT 'warning'::character varying NOT NULL,
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT alert_rules_condition_type_check CHECK (((condition_type)::text = ANY ((ARRAY['node_offline'::character varying, 'sync_behind'::character varying, 'disk_usage'::character varying, 'peer_count'::character varying, 'cpu_usage'::character varying, 'memory_usage'::character varying])::text[]))),
    CONSTRAINT alert_rules_severity_check CHECK (((severity)::text = ANY ((ARRAY['critical'::character varying, 'warning'::character varying, 'info'::character varying])::text[])))
);


ALTER TABLE skynet.alert_rules OWNER TO skynet;

--
-- Name: alerts; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.alerts (
    id bigint NOT NULL,
    rule_id uuid,
    node_id uuid,
    node_name character varying(100),
    severity character varying(20) DEFAULT 'warning'::character varying NOT NULL,
    title text NOT NULL,
    message text,
    status character varying(20) DEFAULT 'active'::character varying NOT NULL,
    fingerprint text,
    triggered_at timestamp with time zone DEFAULT now(),
    resolved_at timestamp with time zone,
    acknowledged_at timestamp with time zone,
    acknowledged_by text,
    created_at timestamp with time zone DEFAULT now(),
    rule_type character varying(50),
    CONSTRAINT alerts_severity_check CHECK (((severity)::text = ANY ((ARRAY['critical'::character varying, 'warning'::character varying, 'info'::character varying])::text[]))),
    CONSTRAINT alerts_status_check CHECK (((status)::text = ANY ((ARRAY['active'::character varying, 'acknowledged'::character varying, 'resolved'::character varying])::text[])))
);


ALTER TABLE skynet.alerts OWNER TO skynet;

--
-- Name: alerts_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.alerts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.alerts_id_seq OWNER TO skynet;

--
-- Name: alerts_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.alerts_id_seq OWNED BY skynet.alerts.id;


--
-- Name: api_keys; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.api_keys (
    id integer NOT NULL,
    key character varying(72) NOT NULL,
    node_id uuid,
    name character varying(100),
    permissions text[] DEFAULT '{heartbeat,metrics,notifications}'::text[],
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    last_used_at timestamp with time zone,
    rate_limit_rpm integer DEFAULT 60,
    requests_this_min integer DEFAULT 0,
    rate_window_start timestamp with time zone DEFAULT now()
);


ALTER TABLE skynet.api_keys OWNER TO skynet;

--
-- Name: api_keys_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.api_keys_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.api_keys_id_seq OWNER TO skynet;

--
-- Name: api_keys_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.api_keys_id_seq OWNED BY skynet.api_keys.id;


--
-- Name: banned_peers; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.banned_peers (
    id integer NOT NULL,
    enode text NOT NULL,
    remote_ip character varying(45),
    reason character varying(200),
    banned_at timestamp with time zone DEFAULT now(),
    banned_by character varying(100) DEFAULT 'auto'::character varying
);


ALTER TABLE skynet.banned_peers OWNER TO skynet;

--
-- Name: banned_peers_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.banned_peers_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.banned_peers_id_seq OWNER TO skynet;

--
-- Name: banned_peers_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.banned_peers_id_seq OWNED BY skynet.banned_peers.id;


--
-- Name: command_queue; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.command_queue (
    id integer NOT NULL,
    node_id uuid,
    command character varying(50) NOT NULL,
    params jsonb DEFAULT '{}'::jsonb,
    status character varying(20) DEFAULT 'pending'::character varying,
    created_at timestamp with time zone DEFAULT now(),
    sent_at timestamp with time zone,
    completed_at timestamp with time zone,
    result jsonb,
    CONSTRAINT command_queue_status_check CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'sent'::character varying, 'completed'::character varying, 'failed'::character varying])::text[])))
);


ALTER TABLE skynet.command_queue OWNER TO skynet;

--
-- Name: command_queue_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.command_queue_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.command_queue_id_seq OWNER TO skynet;

--
-- Name: command_queue_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.command_queue_id_seq OWNED BY skynet.command_queue.id;


--
-- Name: consensus_health; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.consensus_health (
    id bigint NOT NULL,
    health_score integer NOT NULL,
    participation_percent real,
    qc_validity_percent real,
    gap_rate_percent real,
    active_validators integer,
    total_validators integer,
    epoch_number integer,
    block_number bigint,
    details jsonb DEFAULT '{}'::jsonb,
    calculated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT consensus_health_health_score_check CHECK (((health_score >= 0) AND (health_score <= 100)))
);


ALTER TABLE skynet.consensus_health OWNER TO skynet;

--
-- Name: consensus_health_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.consensus_health_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.consensus_health_id_seq OWNER TO skynet;

--
-- Name: consensus_health_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.consensus_health_id_seq OWNED BY skynet.consensus_health.id;


--
-- Name: db_size_history; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.db_size_history (
    id bigint NOT NULL,
    node_id uuid NOT NULL,
    total_size bigint,
    chaindata_size bigint,
    ancient_size bigint,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL
);


ALTER TABLE skynet.db_size_history OWNER TO skynet;

--
-- Name: db_size_history_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.db_size_history_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.db_size_history_id_seq OWNER TO skynet;

--
-- Name: db_size_history_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.db_size_history_id_seq OWNED BY skynet.db_size_history.id;


--
-- Name: expiry_monitors; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.expiry_monitors (
    id bigint NOT NULL,
    kind text NOT NULL,
    target text NOT NULL,
    port integer DEFAULT 443 NOT NULL,
    label text NOT NULL,
    chain_id integer,
    is_active boolean DEFAULT true NOT NULL,
    expires_at timestamp with time zone,
    issuer text,
    subject text,
    last_checked_at timestamp with time zone,
    last_error text,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT expiry_monitors_kind_check CHECK ((kind = ANY (ARRAY['tls'::text, 'domain'::text])))
);


ALTER TABLE skynet.expiry_monitors OWNER TO skynet;

--
-- Name: expiry_monitors_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.expiry_monitors_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.expiry_monitors_id_seq OWNER TO skynet;

--
-- Name: expiry_monitors_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.expiry_monitors_id_seq OWNED BY skynet.expiry_monitors.id;


--
-- Name: gap_blocks; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.gap_blocks (
    id bigint NOT NULL,
    block_number bigint NOT NULL,
    epoch_number integer NOT NULL,
    round_number integer,
    expected_producer character varying(42) NOT NULL,
    actual_producer character varying(42),
    gap_type character varying(20),
    time_to_next_block_ms integer,
    detected_at timestamp with time zone DEFAULT now(),
    CONSTRAINT gap_blocks_gap_type_check CHECK (((gap_type)::text = ANY ((ARRAY['missed_turn'::character varying, 'late_block'::character varying, 'forked'::character varying])::text[])))
);


ALTER TABLE skynet.gap_blocks OWNER TO skynet;

--
-- Name: gap_blocks_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.gap_blocks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.gap_blocks_id_seq OWNER TO skynet;

--
-- Name: gap_blocks_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.gap_blocks_id_seq OWNED BY skynet.gap_blocks.id;


--
-- Name: incidents; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.incidents (
    id bigint NOT NULL,
    node_id uuid,
    type character varying(50) NOT NULL,
    severity character varying(10) NOT NULL,
    title character varying(200) NOT NULL,
    description text,
    suggested_fix text,
    status character varying(20) DEFAULT 'active'::character varying,
    detected_at timestamp with time zone DEFAULT now(),
    resolved_at timestamp with time zone,
    auto_detected boolean DEFAULT true,
    last_seen timestamp with time zone,
    fingerprint text,
    message text,
    context jsonb,
    context_history jsonb DEFAULT '[]'::jsonb,
    occurrence_count integer DEFAULT 1,
    first_seen timestamp with time zone DEFAULT now(),
    heal_action text,
    heal_success boolean,
    heal_attempts integer DEFAULT 0,
    CONSTRAINT incidents_severity_check CHECK (((severity)::text = ANY ((ARRAY['critical'::character varying, 'warning'::character varying, 'info'::character varying])::text[]))),
    CONSTRAINT incidents_status_check CHECK (((status)::text = ANY ((ARRAY['active'::character varying, 'acknowledged'::character varying, 'resolved'::character varying])::text[])))
);


ALTER TABLE skynet.incidents OWNER TO skynet;

--
-- Name: incidents_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.incidents_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.incidents_id_seq OWNER TO skynet;

--
-- Name: incidents_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.incidents_id_seq OWNED BY skynet.incidents.id;


--
-- Name: issues; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.issues (
    id bigint NOT NULL,
    node_id uuid,
    node_name character varying(100),
    type character varying(50) NOT NULL,
    severity character varying(20) DEFAULT 'medium'::character varying NOT NULL,
    title text NOT NULL,
    description text,
    diagnostics jsonb,
    status character varying(20) DEFAULT 'open'::character varying NOT NULL,
    github_issue_url text,
    github_pr_url text,
    solution_code text,
    solution_description text,
    duplicate_of bigint,
    occurrence_count integer DEFAULT 1,
    first_seen timestamp with time zone DEFAULT now(),
    last_seen timestamp with time zone DEFAULT now(),
    resolved_at timestamp with time zone,
    resolved_by character varying(100),
    created_at timestamp with time zone DEFAULT now(),
    resolution_note text,
    CONSTRAINT issues_severity_check CHECK (((severity)::text = ANY ((ARRAY['critical'::character varying, 'high'::character varying, 'medium'::character varying, 'low'::character varying, 'info'::character varying])::text[])))
);


ALTER TABLE skynet.issues OWNER TO skynet;

--
-- Name: issues_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.issues_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.issues_id_seq OWNER TO skynet;

--
-- Name: issues_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.issues_id_seq OWNED BY skynet.issues.id;


--
-- Name: maintenance_log; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.maintenance_log (
    id integer NOT NULL,
    operation character varying(50) NOT NULL,
    metrics_deleted bigint,
    peers_deleted bigint,
    incidents_archived bigint,
    executed_at timestamp with time zone DEFAULT now()
);


ALTER TABLE skynet.maintenance_log OWNER TO skynet;

--
-- Name: maintenance_log_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.maintenance_log_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.maintenance_log_id_seq OWNER TO skynet;

--
-- Name: maintenance_log_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.maintenance_log_id_seq OWNED BY skynet.maintenance_log.id;


--
-- Name: masternode_snapshots; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.masternode_snapshots (
    id bigint NOT NULL,
    address character varying(42) NOT NULL,
    status character varying(20) NOT NULL,
    owner character varying(42),
    stake_xdc numeric(30,2),
    voter_count integer DEFAULT 0,
    ethstats_name character varying(200),
    epoch integer,
    round integer,
    block_number bigint,
    collected_at timestamp with time zone DEFAULT now(),
    CONSTRAINT masternode_snapshots_status_check CHECK (((status)::text = ANY ((ARRAY['active'::character varying, 'standby'::character varying, 'penalized'::character varying])::text[])))
);


ALTER TABLE skynet.masternode_snapshots OWNER TO skynet;

--
-- Name: masternode_snapshots_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.masternode_snapshots_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.masternode_snapshots_id_seq OWNER TO skynet;

--
-- Name: masternode_snapshots_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.masternode_snapshots_id_seq OWNED BY skynet.masternode_snapshots.id;


--
-- Name: migrations; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.migrations (
    id integer NOT NULL,
    name character varying(255) NOT NULL,
    applied_at timestamp with time zone DEFAULT now()
);


ALTER TABLE skynet.migrations OWNER TO skynet;

--
-- Name: migrations_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.migrations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.migrations_id_seq OWNER TO skynet;

--
-- Name: migrations_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.migrations_id_seq OWNED BY skynet.migrations.id;


--
-- Name: network_health; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.network_health (
    id bigint NOT NULL,
    health_score integer,
    total_nodes integer,
    healthy_nodes integer,
    degraded_nodes integer,
    offline_nodes integer,
    total_peers integer,
    avg_block_height bigint,
    max_block_height bigint,
    nakamoto_coefficient integer,
    avg_sync_percent real,
    avg_rpc_latency_ms integer,
    collected_at timestamp with time zone DEFAULT now()
);


ALTER TABLE skynet.network_health OWNER TO skynet;

--
-- Name: network_health_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.network_health_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.network_health_id_seq OWNER TO skynet;

--
-- Name: network_health_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.network_health_id_seq OWNED BY skynet.network_health.id;


--
-- Name: node_metrics; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.node_metrics (
    id bigint NOT NULL,
    node_id uuid,
    block_height bigint,
    sync_percent real,
    peer_count integer,
    cpu_percent real,
    memory_percent real,
    disk_percent real,
    disk_used_gb real,
    disk_total_gb real,
    tx_pool_pending integer,
    tx_pool_queued integer,
    gas_price bigint,
    tps real,
    rpc_latency_ms integer,
    is_syncing boolean,
    client_version character varying(200),
    protocol_version character varying(20),
    coinbase character varying(50),
    collected_at timestamp with time zone DEFAULT now(),
    block_hash character varying(66),
    sentries jsonb,
    qc_valid boolean,
    qc_signatures integer,
    qc_threshold integer,
    vote_count integer,
    vote_participation_percent real,
    validator_index integer,
    block_producer character varying(42) DEFAULT NULL::character varying,
    expected_block_producer character varying(42) DEFAULT NULL::character varying,
    gap_block_detected boolean DEFAULT false,
    stall_hours real DEFAULT 0,
    stalled_at_block bigint DEFAULT 0,
    chain_data_size bigint,
    database_size bigint,
    storage_type character varying(20),
    iops_estimate integer,
    os_type character varying(50),
    os_release character varying(100),
    os_arch character varying(20),
    kernel_version character varying(100),
    health_score real,
    client_type character varying(50),
    node_type character varying(50),
    ipv4 inet,
    db_engine character varying(50),
    db_total_size bigint,
    db_chaindata_size bigint,
    db_ancient_size bigint,
    db_state_size bigint,
    consensus_epoch integer,
    consensus_round integer,
    consensus_v2 boolean,
    epoch_progress real,
    chain_id bigint,
    ipv6 inet,
    security_score integer,
    security_issues jsonb,
    storage_model character varying(100),
    mount_point character varying(255),
    mount_percent real,
    disk_read_bps double precision,
    disk_write_bps double precision,
    disk_iops real,
    net_rx_bps double precision,
    net_tx_bps double precision
);


ALTER TABLE skynet.node_metrics OWNER TO skynet;

--
-- Name: COLUMN node_metrics.sentries; Type: COMMENT; Schema: skynet; Owner: skynet
--

COMMENT ON COLUMN skynet.node_metrics.sentries IS 'Erigon dual sentry P2P data: [{ port, protocol, peers }]';


--
-- Name: COLUMN node_metrics.stall_hours; Type: COMMENT; Schema: skynet; Owner: skynet
--

COMMENT ON COLUMN skynet.node_metrics.stall_hours IS 'Hours the node has been stuck on the same block';


--
-- Name: COLUMN node_metrics.stalled_at_block; Type: COMMENT; Schema: skynet; Owner: skynet
--

COMMENT ON COLUMN skynet.node_metrics.stalled_at_block IS 'Block number where the node got stuck';


--
-- Name: node_metrics_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.node_metrics_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.node_metrics_id_seq OWNER TO skynet;

--
-- Name: node_metrics_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.node_metrics_id_seq OWNED BY skynet.node_metrics.id;


--
-- Name: nodes; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.nodes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(100) NOT NULL,
    host character varying(255) NOT NULL,
    role character varying(20) NOT NULL,
    location_city character varying(100),
    location_country character varying(5),
    location_lat double precision,
    location_lng double precision,
    tags text[] DEFAULT '{}'::text[],
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    client_version character varying(100),
    ws_url text,
    fcu_status text,
    fcu_checked_at timestamp with time zone,
    ipv4 inet,
    client_type character varying(50),
    ipv6 inet,
    node_type character varying(50),
    network character varying(50),
    chain_id bigint,
    sync_mode character varying(20),
    email character varying(255),
    telegram character varying(100),
    enode text,
    coinbase character varying(50),
    docker_image character varying(255),
    last_heartbeat timestamp with time zone,
    last_seen timestamp with time zone,
    block_height bigint,
    block_hash character varying(66),
    agent_url text,
    rpc_url text,
    sync_percent real,
    peer_count integer,
    status character varying(20),
    fingerprint text,
    agent_key text,
    api_key text,
    is_syncing boolean,
    health_score integer,
    sync_started_at timestamp with time zone,
    sync_start_block bigint,
    sync_target_block bigint,
    sync_completed_at timestamp with time zone,
    sync_duration_seconds integer,
    state_scheme character varying(20),
    startup_params text,
    db_engine character varying(50),
    storage_type character varying(20),
    os_info jsonb,
    db_total_size bigint,
    db_chaindata_size bigint,
    db_ancient_size bigint,
    peer_geth integer DEFAULT 0,
    peer_erigon integer DEFAULT 0,
    peer_nm integer DEFAULT 0,
    peer_reth integer DEFAULT 0,
    peer_unknown integer DEFAULT 0,
    os_type character varying(50),
    os_release character varying(100),
    os_arch character varying(20),
    kernel_version character varying(100),
    cpu_percent real,
    memory_percent real,
    disk_percent real,
    disk_used_gb real,
    disk_total_gb real,
    security_score integer,
    security_issues jsonb,
    stalled boolean DEFAULT false,
    last_restart timestamp with time zone,
    CONSTRAINT nodes_role_check CHECK (((role)::text = ANY ((ARRAY['masternode'::character varying, 'fullnode'::character varying, 'archive'::character varying, 'rpc'::character varying])::text[])))
);


ALTER TABLE skynet.nodes OWNER TO skynet;

--
-- Name: peer_snapshots; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.peer_snapshots (
    id bigint NOT NULL,
    node_id uuid,
    peer_enode text NOT NULL,
    peer_name character varying(200),
    remote_ip character varying(45),
    remote_port integer,
    client_version character varying(200),
    protocols text[],
    direction character varying(10),
    latency_ms integer,
    country character varying(5),
    city character varying(100),
    asn character varying(50),
    score integer DEFAULT 50,
    collected_at timestamp with time zone DEFAULT now(),
    client_type character varying(50)
);


ALTER TABLE skynet.peer_snapshots OWNER TO skynet;

--
-- Name: peer_snapshots_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.peer_snapshots_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.peer_snapshots_id_seq OWNER TO skynet;

--
-- Name: peer_snapshots_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.peer_snapshots_id_seq OWNED BY skynet.peer_snapshots.id;


--
-- Name: restart_history; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.restart_history (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    node_id uuid NOT NULL,
    restarted_at timestamp with time zone DEFAULT now() NOT NULL,
    reason text,
    restart_type character varying(20) DEFAULT 'soft'::character varying NOT NULL,
    result character varying(20) DEFAULT 'pending'::character varying NOT NULL,
    blocks_before bigint,
    blocks_after bigint,
    client_type character varying(50)
);


ALTER TABLE skynet.restart_history OWNER TO skynet;


--
-- Name: qc_metrics; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.qc_metrics (
    id bigint NOT NULL,
    block_number bigint NOT NULL,
    block_hash character varying(66),
    epoch_number integer NOT NULL,
    round_number integer,
    qc_valid boolean DEFAULT false,
    signature_count integer DEFAULT 0,
    threshold_required integer DEFAULT 0,
    time_to_qc_ms integer,
    first_vote_time timestamp with time zone,
    qc_formed_at timestamp with time zone,
    validators_signed text[],
    collected_at timestamp with time zone DEFAULT now()
);


ALTER TABLE skynet.qc_metrics OWNER TO skynet;

--
-- Name: qc_metrics_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.qc_metrics_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.qc_metrics_id_seq OWNER TO skynet;

--
-- Name: qc_metrics_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.qc_metrics_id_seq OWNED BY skynet.qc_metrics.id;


--
-- Name: upgrade_plans; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.upgrade_plans (
    id integer NOT NULL,
    name character varying(200) NOT NULL,
    target_version character varying(50),
    strategy character varying(20) DEFAULT 'rolling'::character varying,
    node_ids uuid[],
    status character varying(20) DEFAULT 'planned'::character varying,
    scheduled_at timestamp with time zone,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    notes text,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE skynet.upgrade_plans OWNER TO skynet;

--
-- Name: upgrade_plans_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.upgrade_plans_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.upgrade_plans_id_seq OWNER TO skynet;

--
-- Name: upgrade_plans_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.upgrade_plans_id_seq OWNED BY skynet.upgrade_plans.id;


--
-- Name: v_current_consensus; Type: VIEW; Schema: skynet; Owner: skynet
--

CREATE VIEW skynet.v_current_consensus AS
 SELECT block_height,
    consensus_epoch AS epoch_number,
    consensus_round AS round_number,
    qc_valid,
    qc_signatures,
    qc_threshold,
    vote_count,
    vote_participation_percent,
    gap_block_detected,
    block_producer,
    expected_block_producer,
    collected_at
   FROM skynet.node_metrics nm
  WHERE (collected_at = ( SELECT max(node_metrics.collected_at) AS max
           FROM skynet.node_metrics
          WHERE (node_metrics.block_height IS NOT NULL)));


ALTER VIEW skynet.v_current_consensus OWNER TO skynet;

--
-- Name: validator_performance; Type: TABLE; Schema: skynet; Owner: skynet
--

CREATE TABLE IF NOT EXISTS skynet.validator_performance (
    id bigint NOT NULL,
    address character varying(42) NOT NULL,
    epoch_number integer NOT NULL,
    uptime_percent real,
    blocks_produced integer DEFAULT 0,
    blocks_expected integer DEFAULT 0,
    block_production_rate real,
    votes_participated integer DEFAULT 0,
    votes_expected integer DEFAULT 0,
    vote_participation_percent real,
    qc_contributions integer DEFAULT 0,
    qc_contribution_percent real,
    missed_blocks integer DEFAULT 0,
    gap_blocks_created integer DEFAULT 0,
    overall_score integer,
    calculated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT validator_performance_overall_score_check CHECK (((overall_score >= 0) AND (overall_score <= 100)))
);


ALTER TABLE skynet.validator_performance OWNER TO skynet;

--
-- Name: validator_performance_id_seq; Type: SEQUENCE; Schema: skynet; Owner: skynet
--

CREATE SEQUENCE skynet.validator_performance_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE skynet.validator_performance_id_seq OWNER TO skynet;

--
-- Name: validator_performance_id_seq; Type: SEQUENCE OWNED BY; Schema: skynet; Owner: skynet
--

ALTER SEQUENCE skynet.validator_performance_id_seq OWNED BY skynet.validator_performance.id;


--
-- Name: alert_history id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_history ALTER COLUMN id SET DEFAULT nextval('skynet.alert_history_id_seq'::regclass);


--
-- Name: alerts id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alerts ALTER COLUMN id SET DEFAULT nextval('skynet.alerts_id_seq'::regclass);


--
-- Name: api_keys id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.api_keys ALTER COLUMN id SET DEFAULT nextval('skynet.api_keys_id_seq'::regclass);


--
-- Name: banned_peers id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.banned_peers ALTER COLUMN id SET DEFAULT nextval('skynet.banned_peers_id_seq'::regclass);


--
-- Name: command_queue id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.command_queue ALTER COLUMN id SET DEFAULT nextval('skynet.command_queue_id_seq'::regclass);


--
-- Name: consensus_health id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.consensus_health ALTER COLUMN id SET DEFAULT nextval('skynet.consensus_health_id_seq'::regclass);


--
-- Name: db_size_history id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.db_size_history ALTER COLUMN id SET DEFAULT nextval('skynet.db_size_history_id_seq'::regclass);


--
-- Name: expiry_monitors id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.expiry_monitors ALTER COLUMN id SET DEFAULT nextval('skynet.expiry_monitors_id_seq'::regclass);


--
-- Name: gap_blocks id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.gap_blocks ALTER COLUMN id SET DEFAULT nextval('skynet.gap_blocks_id_seq'::regclass);


--
-- Name: incidents id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.incidents ALTER COLUMN id SET DEFAULT nextval('skynet.incidents_id_seq'::regclass);


--
-- Name: issues id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.issues ALTER COLUMN id SET DEFAULT nextval('skynet.issues_id_seq'::regclass);


--
-- Name: maintenance_log id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.maintenance_log ALTER COLUMN id SET DEFAULT nextval('skynet.maintenance_log_id_seq'::regclass);


--
-- Name: masternode_snapshots id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.masternode_snapshots ALTER COLUMN id SET DEFAULT nextval('skynet.masternode_snapshots_id_seq'::regclass);


--
-- Name: migrations id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.migrations ALTER COLUMN id SET DEFAULT nextval('skynet.migrations_id_seq'::regclass);


--
-- Name: network_health id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.network_health ALTER COLUMN id SET DEFAULT nextval('skynet.network_health_id_seq'::regclass);


--
-- Name: node_metrics id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.node_metrics ALTER COLUMN id SET DEFAULT nextval('skynet.node_metrics_id_seq'::regclass);


--
-- Name: peer_snapshots id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.peer_snapshots ALTER COLUMN id SET DEFAULT nextval('skynet.peer_snapshots_id_seq'::regclass);


--
-- Name: qc_metrics id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.qc_metrics ALTER COLUMN id SET DEFAULT nextval('skynet.qc_metrics_id_seq'::regclass);


--
-- Name: upgrade_plans id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.upgrade_plans ALTER COLUMN id SET DEFAULT nextval('skynet.upgrade_plans_id_seq'::regclass);


--
-- Name: validator_performance id; Type: DEFAULT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.validator_performance ALTER COLUMN id SET DEFAULT nextval('skynet.validator_performance_id_seq'::regclass);


--
-- Name: alert_channels alert_channels_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_channels
    ADD CONSTRAINT alert_channels_pkey PRIMARY KEY (id);


--
-- Name: alert_history alert_history_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_history
    ADD CONSTRAINT alert_history_pkey PRIMARY KEY (id);


--
-- Name: alert_rule_channels alert_rule_channels_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_rule_channels
    ADD CONSTRAINT alert_rule_channels_pkey PRIMARY KEY (rule_id, channel_id);


--
-- Name: alert_rules alert_rules_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_rules
    ADD CONSTRAINT alert_rules_pkey PRIMARY KEY (id);


--
-- Name: alerts alerts_fingerprint_key; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alerts
    ADD CONSTRAINT alerts_fingerprint_key UNIQUE (fingerprint);


--
-- Name: alerts alerts_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alerts
    ADD CONSTRAINT alerts_pkey PRIMARY KEY (id);


--
-- Name: api_keys api_keys_key_key; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.api_keys
    ADD CONSTRAINT api_keys_key_key UNIQUE (key);


--
-- Name: api_keys api_keys_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);


--
-- Name: banned_peers banned_peers_enode_key; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.banned_peers
    ADD CONSTRAINT banned_peers_enode_key UNIQUE (enode);


--
-- Name: banned_peers banned_peers_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.banned_peers
    ADD CONSTRAINT banned_peers_pkey PRIMARY KEY (id);


--
-- Name: command_queue command_queue_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.command_queue
    ADD CONSTRAINT command_queue_pkey PRIMARY KEY (id);


--
-- Name: consensus_health consensus_health_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.consensus_health
    ADD CONSTRAINT consensus_health_pkey PRIMARY KEY (id);


--
-- Name: db_size_history db_size_history_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.db_size_history
    ADD CONSTRAINT db_size_history_pkey PRIMARY KEY (id);


--
-- Name: expiry_monitors expiry_monitors_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.expiry_monitors
    ADD CONSTRAINT expiry_monitors_pkey PRIMARY KEY (id);


--
-- Name: gap_blocks gap_blocks_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.gap_blocks
    ADD CONSTRAINT gap_blocks_pkey PRIMARY KEY (id);


--
-- Name: incidents incidents_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.incidents
    ADD CONSTRAINT incidents_pkey PRIMARY KEY (id);


--
-- Name: issues issues_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.issues
    ADD CONSTRAINT issues_pkey PRIMARY KEY (id);


--
-- Name: maintenance_log maintenance_log_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.maintenance_log
    ADD CONSTRAINT maintenance_log_pkey PRIMARY KEY (id);


--
-- Name: masternode_snapshots masternode_snapshots_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.masternode_snapshots
    ADD CONSTRAINT masternode_snapshots_pkey PRIMARY KEY (id);


--
-- Name: migrations migrations_name_key; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.migrations
    ADD CONSTRAINT migrations_name_key UNIQUE (name);


--
-- Name: migrations migrations_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.migrations
    ADD CONSTRAINT migrations_pkey PRIMARY KEY (id);


--
-- Name: network_health network_health_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.network_health
    ADD CONSTRAINT network_health_pkey PRIMARY KEY (id);


--
-- Name: node_metrics node_metrics_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.node_metrics
    ADD CONSTRAINT node_metrics_pkey PRIMARY KEY (id);


--
-- Name: nodes nodes_name_key; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.nodes
    ADD CONSTRAINT nodes_name_key UNIQUE (name);


--
-- Name: nodes nodes_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.nodes
    ADD CONSTRAINT nodes_pkey PRIMARY KEY (id);


--
-- Name: peer_snapshots peer_snapshots_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.peer_snapshots
    ADD CONSTRAINT peer_snapshots_pkey PRIMARY KEY (id);


--
-- Name: restart_history restart_history_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.restart_history
    ADD CONSTRAINT restart_history_pkey PRIMARY KEY (id);


--
-- Name: qc_metrics qc_metrics_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.qc_metrics
    ADD CONSTRAINT qc_metrics_pkey PRIMARY KEY (id);


--
-- Name: upgrade_plans upgrade_plans_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.upgrade_plans
    ADD CONSTRAINT upgrade_plans_pkey PRIMARY KEY (id);


--
-- Name: validator_performance validator_performance_pkey; Type: CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.validator_performance
    ADD CONSTRAINT validator_performance_pkey PRIMARY KEY (id);


--
-- Name: idx_alert_history_fired; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alert_history_fired ON skynet.alert_history USING btree (fired_at DESC);


--
-- Name: idx_alert_history_node; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alert_history_node ON skynet.alert_history USING btree (node_id);


--
-- Name: idx_alert_history_node_id; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alert_history_node_id ON skynet.alert_history USING btree (node_id);


--
-- Name: idx_alert_history_rule_id; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alert_history_rule_id ON skynet.alert_history USING btree (rule_id);


--
-- Name: idx_alert_history_status; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alert_history_status ON skynet.alert_history USING btree (status, fired_at DESC);


--
-- Name: idx_alert_rules_active; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alert_rules_active ON skynet.alert_rules USING btree (is_active);


--
-- Name: idx_alert_rules_node; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alert_rules_node ON skynet.alert_rules USING btree (node_id);


--
-- Name: idx_alert_rules_node_id; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alert_rules_node_id ON skynet.alert_rules USING btree (node_id);


--
-- Name: idx_alerts_node; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alerts_node ON skynet.alerts USING btree (node_id);


--
-- Name: idx_alerts_rule_type_node; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alerts_rule_type_node ON skynet.alerts USING btree (rule_type, node_id, triggered_at DESC) WHERE (rule_type IS NOT NULL);


--
-- Name: idx_alerts_status_triggered; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_alerts_status_triggered ON skynet.alerts USING btree (status, triggered_at DESC);


--
-- Name: idx_api_keys_key; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_api_keys_key ON skynet.api_keys USING btree (key);


--
-- Name: idx_api_keys_node; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_api_keys_node ON skynet.api_keys USING btree (node_id);


--
-- Name: idx_commands_node_status; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_commands_node_status ON skynet.command_queue USING btree (node_id, status);


--
-- Name: idx_commands_pending; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_commands_pending ON skynet.command_queue USING btree (status, created_at) WHERE ((status)::text = 'pending'::text);


--
-- Name: idx_consensus_health_epoch; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_consensus_health_epoch ON skynet.consensus_health USING btree (epoch_number);


--
-- Name: idx_consensus_health_time; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_consensus_health_time ON skynet.consensus_health USING btree (calculated_at DESC);


--
-- Name: idx_db_size_history_node_time; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_db_size_history_node_time ON skynet.db_size_history USING btree (node_id, recorded_at DESC);


--
-- Name: idx_expiry_monitors_active; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_expiry_monitors_active ON skynet.expiry_monitors USING btree (kind, id) WHERE (is_active = true);


--
-- Name: idx_expiry_monitors_target; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE UNIQUE INDEX IF NOT EXISTS idx_expiry_monitors_target ON skynet.expiry_monitors USING btree (kind, lower(target), port);


--
-- Name: idx_gap_blocks_block; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_gap_blocks_block ON skynet.gap_blocks USING btree (block_number);


--
-- Name: idx_gap_blocks_detected; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_gap_blocks_detected ON skynet.gap_blocks USING btree (detected_at DESC);


--
-- Name: idx_gap_blocks_epoch; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_gap_blocks_epoch ON skynet.gap_blocks USING btree (epoch_number);


--
-- Name: idx_gap_blocks_producer; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_gap_blocks_producer ON skynet.gap_blocks USING btree (expected_producer);


--
-- Name: idx_health_time; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_health_time ON skynet.network_health USING btree (collected_at DESC);


--
-- Name: idx_incidents_fingerprint_unique; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_fingerprint_unique ON skynet.incidents USING btree (fingerprint) WHERE (fingerprint IS NOT NULL);


--
-- Name: idx_incidents_status; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_incidents_status ON skynet.incidents USING btree (status, detected_at DESC);


--
-- Name: idx_issues_node; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_issues_node ON skynet.issues USING btree (node_id);


--
-- Name: idx_issues_status_severity; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_issues_status_severity ON skynet.issues USING btree (status, severity);


--
-- Name: idx_metrics_block_hash; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_metrics_block_hash ON skynet.node_metrics USING btree (block_hash) WHERE (block_hash IS NOT NULL);


--
-- Name: idx_nodes_block_hash; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_nodes_block_hash ON skynet.nodes USING btree (block_hash) WHERE (block_hash IS NOT NULL);


--
-- Name: idx_metrics_client_time; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_metrics_client_time ON skynet.node_metrics USING btree (client_type, collected_at DESC);


--
-- Name: idx_metrics_height_hash; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_metrics_height_hash ON skynet.node_metrics USING btree (block_height, block_hash) WHERE (block_hash IS NOT NULL);


--
-- Name: idx_metrics_node_time; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_metrics_node_time ON skynet.node_metrics USING btree (node_id, collected_at DESC);


--
-- Name: idx_metrics_stall; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_metrics_stall ON skynet.node_metrics USING btree (node_id, stall_hours DESC) WHERE (stall_hours > (0)::double precision);


--
-- Name: idx_mn_addr_time; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_mn_addr_time ON skynet.masternode_snapshots USING btree (address, collected_at DESC);


--
-- Name: idx_mn_epoch; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_mn_epoch ON skynet.masternode_snapshots USING btree (epoch);


--
-- Name: idx_peers_node_time; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_peers_node_time ON skynet.peer_snapshots USING btree (node_id, collected_at DESC);


--
-- Name: idx_restart_history_node_time; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_restart_history_node_time ON skynet.restart_history USING btree (node_id, restarted_at DESC);


--
-- Name: idx_qc_metrics_block; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_qc_metrics_block ON skynet.qc_metrics USING btree (block_number);


--
-- Name: idx_qc_metrics_collected; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_qc_metrics_collected ON skynet.qc_metrics USING btree (collected_at DESC);


--
-- Name: idx_qc_metrics_epoch; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_qc_metrics_epoch ON skynet.qc_metrics USING btree (epoch_number);


--
-- Name: idx_validator_perf_addr; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_validator_perf_addr ON skynet.validator_performance USING btree (address, calculated_at DESC);


--
-- Name: idx_validator_perf_addr_epoch; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_validator_perf_addr_epoch ON skynet.validator_performance USING btree (address, epoch_number);


--
-- Name: idx_validator_perf_epoch; Type: INDEX; Schema: skynet; Owner: skynet
--

CREATE INDEX IF NOT EXISTS idx_validator_perf_epoch ON skynet.validator_performance USING btree (epoch_number);


--
-- Name: alert_channels update_alert_channels_updated_at; Type: TRIGGER; Schema: skynet; Owner: skynet
--

CREATE TRIGGER update_alert_channels_updated_at BEFORE UPDATE ON skynet.alert_channels FOR EACH ROW EXECUTE FUNCTION skynet.update_updated_at_column();


--
-- Name: alert_rules update_alert_rules_updated_at; Type: TRIGGER; Schema: skynet; Owner: skynet
--

CREATE TRIGGER update_alert_rules_updated_at BEFORE UPDATE ON skynet.alert_rules FOR EACH ROW EXECUTE FUNCTION skynet.update_updated_at_column();


--
-- Name: nodes update_nodes_updated_at; Type: TRIGGER; Schema: skynet; Owner: skynet
--

CREATE TRIGGER update_nodes_updated_at BEFORE UPDATE ON skynet.nodes FOR EACH ROW EXECUTE FUNCTION skynet.update_updated_at_column();


--
-- Name: alert_history alert_history_channel_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_history
    ADD CONSTRAINT alert_history_channel_id_fkey FOREIGN KEY (channel_id) REFERENCES skynet.alert_channels(id) ON DELETE SET NULL;


--
-- Name: alert_history alert_history_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_history
    ADD CONSTRAINT alert_history_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- Name: alert_history alert_history_rule_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_history
    ADD CONSTRAINT alert_history_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES skynet.alert_rules(id) ON DELETE SET NULL;


--
-- Name: alert_rule_channels alert_rule_channels_channel_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_rule_channels
    ADD CONSTRAINT alert_rule_channels_channel_id_fkey FOREIGN KEY (channel_id) REFERENCES skynet.alert_channels(id) ON DELETE CASCADE;


--
-- Name: alert_rule_channels alert_rule_channels_rule_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_rule_channels
    ADD CONSTRAINT alert_rule_channels_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES skynet.alert_rules(id) ON DELETE CASCADE;


--
-- Name: alert_rules alert_rules_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alert_rules
    ADD CONSTRAINT alert_rules_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- Name: alerts alerts_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.alerts
    ADD CONSTRAINT alerts_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- Name: api_keys api_keys_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.api_keys
    ADD CONSTRAINT api_keys_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id);


--
-- Name: command_queue command_queue_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.command_queue
    ADD CONSTRAINT command_queue_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- Name: db_size_history db_size_history_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.db_size_history
    ADD CONSTRAINT db_size_history_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- Name: incidents incidents_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.incidents
    ADD CONSTRAINT incidents_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- Name: issues issues_duplicate_of_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.issues
    ADD CONSTRAINT issues_duplicate_of_fkey FOREIGN KEY (duplicate_of) REFERENCES skynet.issues(id) ON DELETE SET NULL;


--
-- Name: issues issues_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.issues
    ADD CONSTRAINT issues_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- Name: node_metrics node_metrics_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.node_metrics
    ADD CONSTRAINT node_metrics_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- Name: peer_snapshots peer_snapshots_node_id_fkey; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.peer_snapshots
    ADD CONSTRAINT peer_snapshots_node_id_fkey FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- Name: restart_history restart_history_node_fk; Type: FK CONSTRAINT; Schema: skynet; Owner: skynet
--

ALTER TABLE ONLY skynet.restart_history
    ADD CONSTRAINT restart_history_node_fk FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--


