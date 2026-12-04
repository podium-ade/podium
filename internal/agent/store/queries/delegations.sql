-- CreateDelegation records the backend as the row is written, for the same reason a turn
-- does: a playbook's model is a default, and editing the playbook later would otherwise
-- relabel every delegation that ever ran under it.
-- name: CreateDelegation :one
insert into delegations (id, session_id, turn_id, trigger_ref, playbook, instruction, status,
                         created_at, agent, model, effort, provider, read_only)
values (@id, @session_id, @turn_id, @trigger_ref, @playbook, @instruction, @status,
        @created_at, @agent, @model, @effort, @provider, @read_only)
returning *;

-- name: SetDelegationTask :exec
update delegations set task_id = @task_id where id = @id;

-- name: FinishDelegation :exec
update delegations
set status      = @status,
    finished_at = @finished_at,
    final_text  = @final_text,
    num_turns   = @num_turns,
    cost_usd    = @cost_usd
where id = @id;

-- name: GetDelegation :one
select * from delegations where id = @id;

-- name: ListDelegationsForTurn :many
select * from delegations where turn_id = @turn_id order by created_at, id;

-- name: ListRunningDelegations :many
select * from delegations where status = 'running' order by created_at;

-- ListRunningDelegationsForSession is the in-flight delegations of one conversation. A
-- session is the conversation; trigger_ref is not: in a Slack thread it names the one message
-- that asked, so a follow-up in the same thread has a ref of its own.
-- name: ListRunningDelegationsForSession :many
select * from delegations
where session_id = @session_id and status = 'running'
order by created_at;

-- name: ListRunningDelegationsForRef :many
select * from delegations
where trigger_ref = @trigger_ref and status = 'running'
order by created_at;

-- ListFinishedDelegationsForSession is one conversation's tasks that ended after @since,
-- newest first: the ones whose environment may still be up as a preview.
-- name: ListFinishedDelegationsForSession :many
select * from delegations
where session_id = @session_id and status <> 'running' and task_id is not null
  and finished_at > @since
order by finished_at desc
limit @max_rows;

-- SetDelegationAnswered records that a running delegated task has answered and is waiting for
-- a follow-up, or (with null) that a follow-up set it working again.
-- name: SetDelegationAnswered :exec
update delegations set answered_at = @answered_at where id = @id and status = 'running';

-- SetDelegationTriggerRef moves a running delegation to the message it now answers: a
-- follow-up injected into it is what its steps and its answer are said under from then on.
-- name: SetDelegationTriggerRef :exec
update delegations set trigger_ref = @trigger_ref where id = @id and status = 'running';

-- SetDelegationCredential is SetTurnCredential for a delegated task.
-- name: SetDelegationCredential :exec
update delegations
set auth_kind          = nullif(@auth_kind::text, ''),
    credential_owner   = @credential_owner::text,
    credential_account = @credential_account::text
where id = @id;

-- SetDelegationTokens is SetTurnTokens for a delegated task. A task answering a follow-up
-- reports its running total again, so this overwrites, as FinishDelegation's cost does.
-- name: SetDelegationTokens :exec
update delegations
set input_tokens       = @input_tokens,
    output_tokens      = @output_tokens,
    reasoning_tokens   = @reasoning_tokens,
    cache_read_tokens  = @cache_read_tokens,
    cache_write_tokens = @cache_write_tokens
where id = @id;
