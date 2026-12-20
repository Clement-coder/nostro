-- Query the public Hubble token transfer fact table.
-- Run with named parameters: account STRING, start TIMESTAMP, end TIMESTAMP.
-- The row column contains one JSON object, ready for jq -r '.[].row'.
SELECT TO_JSON_STRING(STRUCT(
  t.transaction_hash AS transaction_hash,
  t.transaction_id AS transaction_id,
  t.operation_id AS operation_id,
  t.event_topic AS event_topic,
  t.`from` AS `from`,
  t.`to` AS `to`,
  t.to_muxed AS to_muxed,
  CAST(t.to_muxed_id AS STRING) AS to_muxed_id,
  t.asset_type AS asset_type,
  t.asset_code AS asset_code,
  t.asset_issuer AS asset_issuer,
  t.amount_raw AS amount_raw,
  t.ledger_sequence AS ledger_sequence,
  t.closed_at AS closed_at,
  t.contract_id AS contract_id,
  tx.memo_type AS memo_type,
  tx.memo AS memo
)) AS row
FROM `crypto-stellar.crypto_stellar.token_transfers` AS t
LEFT JOIN `crypto-stellar.crypto_stellar.history_transactions` AS tx
  ON tx.transaction_hash = t.transaction_hash
WHERE (t.`from` = @account OR t.`to` = @account)
  AND t.closed_at >= @start
  AND t.closed_at < @end
ORDER BY t.closed_at, t.transaction_hash, t.operation_id, t.event_topic,
  t.`from`, t.`to`, t.asset_type, t.asset_code, t.asset_issuer, t.amount_raw;
