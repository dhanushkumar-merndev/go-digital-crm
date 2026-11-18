//! The whatsapp-rust storage backend, kept in Postgres.
//!
//! Every value is one row of `personal_whatsapp_keys` (`key_id` -> encrypted value), the
//! table the Node gateway used. A number's keys are read once when its socket starts and
//! held in memory; every change is written through `personal_whatsapp_gateway`
//! (`keys_set`) before the call returns. That RPC refuses a copy that has lost the lease
//! (`PERSONAL_WHATSAPP_LEASE_LOST`), so two copies of crm-whatsapp can never both write one
//! number's keys, and a copy that stops leaves nothing behind that another copy cannot
//! pick up.
//!
//! Behaviour per method follows whatsapp-rust's own `InMemoryBackend` reference.
//! Key ids are namespaced: `id:` identities, `ses:` sessions, `pk:`/`spk:` pre-keys,
//! `sk:` sender keys, `sync:` app-state keys, `ver:` app-state versions, `mac:` mutation
//! MACs, `skd:` sender-key device lists, `lid:`/`pn:` LID mappings, `bk:` base keys,
//! `dev:` device lists, `grp:` group metadata, `tc:` trusted-contact tokens, `sent:` sent
//! messages kept for retries, `msec:` message secrets and `device` for this device.

use std::collections::HashMap;
use std::sync::Arc;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use tokio::sync::Mutex;
use whatsapp_rust::async_trait;
use whatsapp_rust::bytes::Bytes;
use whatsapp_rust::wacore::appstate::hash::HashState;
use whatsapp_rust::wacore::appstate::processor::AppStateMutationMAC;
use whatsapp_rust::wacore::store::Device;
use whatsapp_rust::wacore::store::error::{Result, StoreError};
use whatsapp_rust::wacore::store::traits::{
    AppStateSyncKey, AppSyncStore, DeviceListRecord, DeviceStore, LidPnMappingEntry,
    MsgSecretEntry, MsgSecretStore, ProtocolStore, SignalStore, TcTokenEntry,
    merge_msg_secret_expiry, merge_msg_secret_message_ts,
};

use crate::crypto::KeyCipher;

/// `keys_set` refuses a batch over 2 MB; stay well under it.
const MAX_BATCH_BYTES: usize = 1_000_000;
const MAX_SENT_MESSAGES: usize = 4096;

/// Where key changes are written. The real one is `personal_whatsapp_gateway(keys_set)`.
#[async_trait]
pub trait KeyWriter: Send + Sync + 'static {
    /// `key_id -> ciphertext`, or `null` to delete.
    async fn write(&self, batch: Map<String, Value>) -> std::result::Result<(), String>;
}

pub struct PgStore {
    connection_id: String,
    cipher: KeyCipher,
    writer: Arc<dyn KeyWriter>,
    keys: Mutex<HashMap<String, Vec<u8>>>,
    /// Rows this store does not own: keys the Node gateway wrote for the same number.
    /// They cannot be read by whatsapp-rust, so the number links again and these go.
    stale: std::sync::Mutex<Vec<String>>,
}

/// Every key id this store writes starts with one of these (or is `device`/`sync_latest`).
const OWN_PREFIXES: [&str; 17] = [
    "id:", "ses:", "pk:", "spk:", "sk:", "sync:", "ver:", "mac:", "skd:", "lid:", "pn:", "bk:",
    "dev:", "grp:", "tc:", "sent:", "msec:",
];

fn is_own(key_id: &str) -> bool {
    key_id == "device"
        || key_id == "sync_latest"
        || OWN_PREFIXES.iter().any(|p| key_id.starts_with(p))
}

fn io(message: impl Into<String>) -> StoreError {
    StoreError::Io(std::io::Error::other(message.into()))
}

fn to_json<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|error| StoreError::Serialization(Box::new(error)))
}

fn from_json<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    serde_json::from_slice(bytes).map_err(|error| StoreError::Serialization(Box::new(error)))
}

type Change = (String, Option<Vec<u8>>);

impl PgStore {
    /// Builds the store from the rows already read for this number (`key_id`, ciphertext).
    pub fn load(
        connection_id: &str,
        cipher: KeyCipher,
        writer: Arc<dyn KeyWriter>,
        rows: Vec<(String, String)>,
    ) -> std::result::Result<Self, &'static str> {
        let mut keys = HashMap::with_capacity(rows.len());
        let mut stale = Vec::new();
        for (key_id, ciphertext) in rows {
            if !is_own(&key_id) {
                stale.push(key_id);
                continue;
            }
            let plain = cipher.decrypt(&format!("{connection_id}:{key_id}"), &ciphertext)?;
            keys.insert(key_id, plain);
        }
        Ok(Self {
            connection_id: connection_id.to_owned(),
            cipher,
            writer,
            keys: Mutex::new(keys),
            stale: std::sync::Mutex::new(stale),
        })
    }

    /// Deletes the rows another gateway left for this number.
    pub async fn drop_stale(&self) -> Result<usize> {
        let stale = std::mem::take(&mut *self.stale.lock().unwrap_or_else(|e| e.into_inner()));
        let count = stale.len();
        let mut keys = self.keys.lock().await;
        self.commit(&mut keys, stale.into_iter().map(|k| (k, None)).collect())
            .await?;
        Ok(count)
    }

    pub async fn key_count(&self) -> usize {
        self.keys.lock().await.len()
    }

    /// Whether this number has a linked device this library can resume.
    pub async fn has_device(&self) -> bool {
        self.keys.lock().await.contains_key("device")
    }

    /// Writes the changes, then applies them to memory. The caller holds the lock, so a
    /// read-modify-write cannot interleave with another change to the same number.
    async fn commit(
        &self,
        keys: &mut HashMap<String, Vec<u8>>,
        changes: Vec<Change>,
    ) -> Result<()> {
        if changes.is_empty() {
            return Ok(());
        }
        let mut batch = Map::new();
        let mut size = 0usize;
        for (key_id, value) in &changes {
            let encoded = match value {
                Some(bytes) => Value::String(
                    self.cipher
                        .encrypt(&format!("{}:{key_id}", self.connection_id), bytes),
                ),
                None => Value::Null,
            };
            size += key_id.len() + encoded.as_str().map_or(4, str::len) + 8;
            batch.insert(key_id.clone(), encoded);
            if size >= MAX_BATCH_BYTES {
                self.writer
                    .write(std::mem::take(&mut batch))
                    .await
                    .map_err(io)?;
                size = 0;
            }
        }
        if !batch.is_empty() {
            self.writer.write(batch).await.map_err(io)?;
        }
        for (key_id, value) in changes {
            match value {
                Some(bytes) => keys.insert(key_id, bytes),
                None => keys.remove(&key_id),
            };
        }
        Ok(())
    }

    async fn set(&self, changes: Vec<Change>) -> Result<()> {
        let mut keys = self.keys.lock().await;
        self.commit(&mut keys, changes).await
    }

    async fn get(&self, key_id: &str) -> Option<Vec<u8>> {
        self.keys.lock().await.get(key_id).cloned()
    }

    async fn get_json<T: DeserializeOwned>(&self, key_id: &str) -> Result<Option<T>> {
        match self.get(key_id).await {
            Some(bytes) => from_json(&bytes).map(Some),
            None => Ok(None),
        }
    }

    async fn delete_where(&self, keep: impl Fn(&str, &[u8]) -> bool) -> Result<u32> {
        let mut keys = self.keys.lock().await;
        let gone: Vec<Change> = keys
            .iter()
            .filter(|(key_id, value)| !keep(key_id, value))
            .map(|(key_id, _)| (key_id.clone(), None))
            .collect();
        let count = gone.len() as u32;
        self.commit(&mut keys, gone).await?;
        Ok(count)
    }
}

fn mac_key(name: &str, index_mac: &[u8]) -> String {
    format!("mac:{name}|{}", hex::encode(index_mac))
}

fn sent_key(chat: &str, id: &str) -> String {
    format!("sent:{chat}|{id}")
}

fn secret_key(chat: &str, sender: &str, id: &str) -> String {
    format!("msec:{chat}|{sender}|{id}")
}

fn sent_timestamp(value: &[u8]) -> i64 {
    value
        .get(..8)
        .and_then(|head| head.try_into().ok())
        .map_or(0, i64::from_be_bytes)
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

#[async_trait]
impl SignalStore for PgStore {
    async fn put_identity(&self, address: &str, key: [u8; 32]) -> Result<()> {
        self.set(vec![(format!("id:{address}"), Some(key.to_vec()))])
            .await
    }

    async fn put_identities_batch(&self, identities: &[(Arc<str>, [u8; 32])]) -> Result<()> {
        self.set(
            identities
                .iter()
                .map(|(a, k)| (format!("id:{a}"), Some(k.to_vec())))
                .collect(),
        )
        .await
    }

    async fn load_identity(&self, address: &str) -> Result<Option<[u8; 32]>> {
        Ok(self
            .get(&format!("id:{address}"))
            .await
            .and_then(|v| v.try_into().ok()))
    }

    async fn delete_identity(&self, address: &str) -> Result<()> {
        self.set(vec![(format!("id:{address}"), None)]).await
    }

    async fn get_session(&self, address: &str) -> Result<Option<Bytes>> {
        Ok(self.get(&format!("ses:{address}")).await.map(Bytes::from))
    }

    async fn put_session(&self, address: &str, session: &[u8]) -> Result<()> {
        self.set(vec![(format!("ses:{address}"), Some(session.to_vec()))])
            .await
    }

    async fn put_sessions_batch(&self, sessions: &[(Arc<str>, Bytes)]) -> Result<()> {
        self.set(
            sessions
                .iter()
                .map(|(a, s)| (format!("ses:{a}"), Some(s.to_vec())))
                .collect(),
        )
        .await
    }

    async fn delete_session(&self, address: &str) -> Result<()> {
        self.set(vec![(format!("ses:{address}"), None)]).await
    }

    async fn has_session(&self, address: &str) -> Result<bool> {
        Ok(self
            .keys
            .lock()
            .await
            .contains_key(&format!("ses:{address}")))
    }

    async fn has_signal_state_for_user(&self, user: &str) -> Result<bool> {
        let matches = |address: &str| {
            address
                .strip_prefix(user)
                .is_some_and(|rest| rest.starts_with('@') || rest.starts_with(':'))
        };
        Ok(self.keys.lock().await.keys().any(|key_id| {
            key_id.strip_prefix("ses:").is_some_and(matches)
                || key_id.strip_prefix("id:").is_some_and(matches)
        }))
    }

    async fn store_prekey(&self, id: u32, record: &[u8], _uploaded: bool) -> Result<()> {
        self.set(vec![(format!("pk:{id}"), Some(record.to_vec()))])
            .await
    }

    async fn store_prekeys_batch(&self, keys: &[(u32, Bytes)], _uploaded: bool) -> Result<()> {
        self.set(
            keys.iter()
                .map(|(id, r)| (format!("pk:{id}"), Some(r.to_vec())))
                .collect(),
        )
        .await
    }

    async fn load_prekey(&self, id: u32) -> Result<Option<Bytes>> {
        Ok(self.get(&format!("pk:{id}")).await.map(Bytes::from))
    }

    async fn mark_prekeys_uploaded(&self, _ids: &[u32]) -> Result<()> {
        Ok(())
    }

    async fn remove_prekey(&self, id: u32) -> Result<()> {
        self.set(vec![(format!("pk:{id}"), None)]).await
    }

    async fn get_max_prekey_id(&self) -> Result<u32> {
        Ok(self
            .keys
            .lock()
            .await
            .keys()
            .filter_map(|key_id| key_id.strip_prefix("pk:")?.parse::<u32>().ok())
            .max()
            .unwrap_or(0))
    }

    async fn store_signed_prekey(&self, id: u32, record: &[u8]) -> Result<()> {
        self.set(vec![(format!("spk:{id}"), Some(record.to_vec()))])
            .await
    }

    async fn load_signed_prekey(&self, id: u32) -> Result<Option<Vec<u8>>> {
        Ok(self.get(&format!("spk:{id}")).await)
    }

    async fn load_all_signed_prekeys(&self) -> Result<Vec<(u32, Vec<u8>)>> {
        Ok(self
            .keys
            .lock()
            .await
            .iter()
            .filter_map(|(key_id, v)| Some((key_id.strip_prefix("spk:")?.parse().ok()?, v.clone())))
            .collect())
    }

    async fn remove_signed_prekey(&self, id: u32) -> Result<()> {
        self.set(vec![(format!("spk:{id}"), None)]).await
    }

    async fn put_sender_key(&self, address: &str, record: &[u8]) -> Result<()> {
        self.set(vec![(format!("sk:{address}"), Some(record.to_vec()))])
            .await
    }

    async fn put_sender_keys_batch(&self, sender_keys: &[(Arc<str>, Bytes)]) -> Result<()> {
        self.set(
            sender_keys
                .iter()
                .map(|(a, r)| (format!("sk:{a}"), Some(r.to_vec())))
                .collect(),
        )
        .await
    }

    async fn get_sender_key(&self, address: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.get(&format!("sk:{address}")).await)
    }

    async fn delete_sender_key(&self, address: &str) -> Result<()> {
        self.set(vec![(format!("sk:{address}"), None)]).await
    }
}

#[async_trait]
impl AppSyncStore for PgStore {
    async fn get_sync_key(&self, key_id: &[u8]) -> Result<Option<AppStateSyncKey>> {
        self.get_json(&format!("sync:{}", hex::encode(key_id)))
            .await
    }

    async fn set_sync_key(&self, key_id: &[u8], key: AppStateSyncKey) -> Result<()> {
        self.set(vec![
            (
                format!("sync:{}", hex::encode(key_id)),
                Some(to_json(&key)?),
            ),
            ("sync_latest".to_owned(), Some(key_id.to_vec())),
        ])
        .await
    }

    async fn get_version(&self, name: &str) -> Result<HashState> {
        Ok(self
            .get_json(&format!("ver:{name}"))
            .await?
            .unwrap_or_default())
    }

    async fn set_version(&self, name: &str, state: HashState) -> Result<()> {
        self.set(vec![(format!("ver:{name}"), Some(to_json(&state)?))])
            .await
    }

    async fn put_mutation_macs(
        &self,
        name: &str,
        _version: u64,
        mutations: &[AppStateMutationMAC],
    ) -> Result<()> {
        self.set(
            mutations
                .iter()
                .map(|m| (mac_key(name, &m.index_mac), Some(m.value_mac.clone())))
                .collect(),
        )
        .await
    }

    async fn get_mutation_mac(&self, name: &str, index_mac: &[u8]) -> Result<Option<Vec<u8>>> {
        Ok(self.get(&mac_key(name, index_mac)).await)
    }

    async fn delete_mutation_macs(&self, name: &str, index_macs: &[Vec<u8>]) -> Result<()> {
        self.set(
            index_macs
                .iter()
                .map(|im| (mac_key(name, im), None))
                .collect(),
        )
        .await
    }

    async fn clear_mutation_macs(&self, name: &str) -> Result<()> {
        let prefix = format!("mac:{name}|");
        self.delete_where(|key_id, _| !key_id.starts_with(&prefix))
            .await
            .map(|_| ())
    }

    async fn get_latest_sync_key_id(&self) -> Result<Option<Vec<u8>>> {
        Ok(self.get("sync_latest").await)
    }
}

#[async_trait]
impl ProtocolStore for PgStore {
    async fn get_sender_key_devices(&self, group_jid: &str) -> Result<Vec<(String, bool)>> {
        let map: Option<HashMap<String, bool>> = self.get_json(&format!("skd:{group_jid}")).await?;
        Ok(map.map(|m| m.into_iter().collect()).unwrap_or_default())
    }

    async fn set_sender_key_status(&self, group_jid: &str, entries: &[(&str, bool)]) -> Result<()> {
        let key_id = format!("skd:{group_jid}");
        let mut keys = self.keys.lock().await;
        let mut map: HashMap<String, bool> = match keys.get(&key_id) {
            Some(bytes) => from_json(bytes)?,
            None => HashMap::new(),
        };
        for (device, has_key) in entries {
            map.insert((*device).to_owned(), *has_key);
        }
        let value = to_json(&map)?;
        self.commit(&mut keys, vec![(key_id, Some(value))]).await
    }

    async fn clear_sender_key_devices(&self, group_jid: &str) -> Result<()> {
        self.set(vec![(format!("skd:{group_jid}"), None)]).await
    }

    async fn delete_sender_key_device_rows(&self, device_jids: &[&str]) -> Result<()> {
        if device_jids.is_empty() {
            return Ok(());
        }
        let mut keys = self.keys.lock().await;
        let mut changes = Vec::new();
        for (key_id, bytes) in keys.iter().filter(|(k, _)| k.starts_with("skd:")) {
            let mut map: HashMap<String, bool> = from_json(bytes)?;
            let before = map.len();
            map.retain(|jid, _| !device_jids.contains(&jid.as_str()));
            if map.len() != before {
                changes.push((key_id.clone(), Some(to_json(&map)?)));
            }
        }
        self.commit(&mut keys, changes).await
    }

    async fn clear_all_sender_key_devices(&self) -> Result<()> {
        self.delete_where(|key_id, _| !key_id.starts_with("skd:"))
            .await
            .map(|_| ())
    }

    async fn get_lid_mapping(&self, lid: &str) -> Result<Option<LidPnMappingEntry>> {
        self.get_json(&format!("lid:{lid}")).await
    }

    async fn get_pn_mapping(&self, phone: &str) -> Result<Option<LidPnMappingEntry>> {
        let keys = self.keys.lock().await;
        let Some(lid) = keys.get(&format!("pn:{phone}")) else {
            return Ok(None);
        };
        match keys.get(&format!("lid:{}", String::from_utf8_lossy(lid))) {
            Some(bytes) => from_json(bytes).map(Some),
            None => Ok(None),
        }
    }

    async fn put_lid_mapping(&self, entry: &LidPnMappingEntry) -> Result<()> {
        self.put_lid_mappings(std::slice::from_ref(entry)).await
    }

    async fn put_lid_mappings(&self, entries: &[LidPnMappingEntry]) -> Result<()> {
        let mut keys = self.keys.lock().await;
        let mut changes = Vec::new();
        for entry in entries {
            let lid_key = format!("lid:{}", entry.lid);
            if let Some(old) = keys.get(&lid_key) {
                let old: LidPnMappingEntry = from_json(old)?;
                if old.phone_number != entry.phone_number {
                    changes.push((format!("pn:{}", old.phone_number), None));
                }
            }
            changes.push((
                format!("pn:{}", entry.phone_number),
                Some(entry.lid.as_bytes().to_vec()),
            ));
            changes.push((lid_key, Some(to_json(entry)?)));
        }
        self.commit(&mut keys, changes).await
    }

    async fn get_all_lid_mappings(&self) -> Result<Vec<LidPnMappingEntry>> {
        let keys = self.keys.lock().await;
        keys.iter()
            .filter(|(key_id, _)| key_id.starts_with("lid:"))
            .map(|(_, bytes)| from_json(bytes))
            .collect()
    }

    async fn save_base_key(&self, address: &str, message_id: &str, base_key: &[u8]) -> Result<()> {
        self.set(vec![(
            format!("bk:{address}|{message_id}"),
            Some(base_key.to_vec()),
        )])
        .await
    }

    async fn has_same_base_key(
        &self,
        address: &str,
        message_id: &str,
        current: &[u8],
    ) -> Result<bool> {
        Ok(self
            .get(&format!("bk:{address}|{message_id}"))
            .await
            .is_some_and(|stored| stored == current))
    }

    async fn delete_base_key(&self, address: &str, message_id: &str) -> Result<()> {
        self.set(vec![(format!("bk:{address}|{message_id}"), None)])
            .await
    }

    async fn update_device_list(&self, record: DeviceListRecord) -> Result<()> {
        self.set(vec![(
            format!("dev:{}", record.user),
            Some(to_json(&record)?),
        )])
        .await
    }

    async fn update_device_lists(&self, records: Vec<DeviceListRecord>) -> Result<()> {
        let changes = records
            .iter()
            .map(|r| Ok((format!("dev:{}", r.user), Some(to_json(r)?))))
            .collect::<Result<Vec<_>>>()?;
        self.set(changes).await
    }

    async fn get_devices(&self, user: &str) -> Result<Option<DeviceListRecord>> {
        self.get_json(&format!("dev:{user}")).await
    }

    async fn delete_devices(&self, user: &str) -> Result<()> {
        self.set(vec![(format!("dev:{user}"), None)]).await
    }

    async fn get_group_metadata(&self, group_jid: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.get(&format!("grp:{group_jid}")).await)
    }

    async fn put_group_metadata(&self, group_jid: &str, blob: &[u8]) -> Result<()> {
        self.set(vec![(format!("grp:{group_jid}"), Some(blob.to_vec()))])
            .await
    }

    async fn delete_group_metadata(&self, group_jid: &str) -> Result<()> {
        self.set(vec![(format!("grp:{group_jid}"), None)]).await
    }

    async fn get_tc_token(&self, jid: &str) -> Result<Option<TcTokenEntry>> {
        self.get_json(&format!("tc:{jid}")).await
    }

    async fn put_tc_token(&self, jid: &str, entry: &TcTokenEntry) -> Result<()> {
        self.set(vec![(format!("tc:{jid}"), Some(to_json(entry)?))])
            .await
    }

    async fn delete_tc_token(&self, jid: &str) -> Result<()> {
        self.set(vec![(format!("tc:{jid}"), None)]).await
    }

    async fn get_all_tc_token_jids(&self) -> Result<Vec<String>> {
        Ok(self
            .keys
            .lock()
            .await
            .keys()
            .filter_map(|key_id| key_id.strip_prefix("tc:").map(str::to_owned))
            .collect())
    }

    async fn delete_expired_tc_tokens(&self, token_cutoff: i64, sender_cutoff: i64) -> Result<u32> {
        self.delete_where(|key_id, bytes| {
            if !key_id.starts_with("tc:") {
                return true;
            }
            let Ok(entry) = serde_json::from_slice::<TcTokenEntry>(bytes) else {
                return false;
            };
            let token_live = !entry.token.is_empty() && entry.token_timestamp >= token_cutoff;
            let sender_live = entry.sender_timestamp.is_some_and(|ts| ts >= sender_cutoff);
            token_live || sender_live
        })
        .await
    }

    async fn store_sent_message(
        &self,
        chat_jid: &str,
        message_id: &str,
        payload: &[u8],
    ) -> Result<()> {
        let mut keys = self.keys.lock().await;
        let mut changes = Vec::new();
        let mut sent: Vec<(i64, &String)> = keys
            .iter()
            .filter(|(key_id, _)| key_id.starts_with("sent:"))
            .map(|(key_id, value)| (sent_timestamp(value), key_id))
            .collect();
        if sent.len() >= MAX_SENT_MESSAGES {
            // Same bound as InMemoryBackend: drop the oldest quarter.
            sent.sort();
            let drop = sent.len() - MAX_SENT_MESSAGES * 3 / 4;
            changes.extend(
                sent.iter()
                    .take(drop)
                    .map(|(_, key_id)| ((*key_id).clone(), None)),
            );
        }
        let mut value = now_secs().to_be_bytes().to_vec();
        value.extend_from_slice(payload);
        changes.push((sent_key(chat_jid, message_id), Some(value)));
        self.commit(&mut keys, changes).await
    }

    async fn take_sent_message(&self, chat_jid: &str, message_id: &str) -> Result<Option<Vec<u8>>> {
        let key_id = sent_key(chat_jid, message_id);
        let mut keys = self.keys.lock().await;
        let Some(value) = keys.get(&key_id).cloned() else {
            return Ok(None);
        };
        self.commit(&mut keys, vec![(key_id, None)]).await?;
        Ok(Some(value.get(8..).unwrap_or_default().to_vec()))
    }

    async fn delete_expired_sent_messages(&self, cutoff_timestamp: i64) -> Result<u32> {
        self.delete_where(|key_id, value| {
            !key_id.starts_with("sent:") || sent_timestamp(value) >= cutoff_timestamp
        })
        .await
    }
}

#[async_trait]
impl MsgSecretStore for PgStore {
    async fn put_msg_secrets(&self, entries: Vec<MsgSecretEntry>) -> Result<usize> {
        let stored = entries.len();
        let mut keys = self.keys.lock().await;
        let mut merged: HashMap<String, (Vec<u8>, i64, i64)> = HashMap::new();
        for entry in entries {
            let key_id = secret_key(&entry.chat, &entry.sender, &entry.msg_id);
            let existing = match merged.get(&key_id) {
                Some(row) => Some(row.clone()),
                None => match keys.get(&key_id) {
                    Some(bytes) => Some(from_json::<(Vec<u8>, i64, i64)>(bytes)?),
                    None => None,
                },
            };
            let row = match existing {
                Some((_, expires_at, message_ts)) => (
                    entry.secret.to_vec(),
                    merge_msg_secret_expiry(expires_at, entry.expires_at),
                    merge_msg_secret_message_ts(message_ts, entry.message_ts),
                ),
                None => (entry.secret.to_vec(), entry.expires_at, entry.message_ts),
            };
            merged.insert(key_id, row);
        }
        let changes = merged
            .into_iter()
            .map(|(key_id, row)| Ok((key_id, Some(to_json(&row)?))))
            .collect::<Result<Vec<_>>>()?;
        self.commit(&mut keys, changes).await?;
        Ok(stored)
    }

    async fn get_msg_secret(
        &self,
        chat: &str,
        sender: &str,
        msg_id: &str,
    ) -> Result<Option<Vec<u8>>> {
        Ok(self
            .get_msg_secret_with_ts(chat, sender, msg_id)
            .await?
            .map(|(secret, _)| secret))
    }

    async fn get_msg_secret_with_ts(
        &self,
        chat: &str,
        sender: &str,
        msg_id: &str,
    ) -> Result<Option<(Vec<u8>, i64)>> {
        let row: Option<(Vec<u8>, i64, i64)> =
            self.get_json(&secret_key(chat, sender, msg_id)).await?;
        Ok(row.map(|(secret, _, message_ts)| (secret, message_ts)))
    }

    async fn delete_expired_msg_secrets(&self, cutoff_timestamp: i64) -> Result<u32> {
        self.delete_where(|key_id, bytes| {
            if !key_id.starts_with("msec:") {
                return true;
            }
            serde_json::from_slice::<(Vec<u8>, i64, i64)>(bytes)
                .is_ok_and(|(_, expires_at, _)| expires_at == 0 || expires_at > cutoff_timestamp)
        })
        .await
    }
}

#[async_trait]
impl DeviceStore for PgStore {
    async fn save(&self, device: &Device) -> Result<()> {
        self.set(vec![("device".to_owned(), Some(to_json(device)?))])
            .await
    }

    async fn load(&self) -> Result<Option<Device>> {
        self.get_json("device").await
    }

    async fn exists(&self) -> Result<bool> {
        Ok(self.keys.lock().await.contains_key("device"))
    }

    async fn create(&self) -> Result<i32> {
        let mut keys = self.keys.lock().await;
        if !keys.contains_key("device") {
            let value = to_json(&Device::new())?;
            self.commit(&mut keys, vec![("device".to_owned(), Some(value))])
                .await?;
        }
        Ok(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    #[derive(Default)]
    struct Recorder {
        batches: StdMutex<Vec<Map<String, Value>>>,
        fail: std::sync::atomic::AtomicBool,
    }

    #[async_trait]
    impl KeyWriter for Recorder {
        async fn write(&self, batch: Map<String, Value>) -> std::result::Result<(), String> {
            if self.fail.load(std::sync::atomic::Ordering::Relaxed) {
                return Err("PERSONAL_WHATSAPP_LEASE_LOST".into());
            }
            self.batches.lock().map_err(|_| "poisoned")?.push(batch);
            Ok(())
        }
    }

    fn store(recorder: Arc<Recorder>, rows: Vec<(String, String)>) -> PgStore {
        PgStore::load("c1", KeyCipher::from_bytes([3; 32]), recorder, rows)
            .unwrap_or_else(|e| panic!("{e}"))
    }

    /// What was written, decrypted: the rows another copy would load.
    fn persisted(recorder: &Recorder) -> Vec<(String, String)> {
        let mut rows: HashMap<String, Option<String>> = HashMap::new();
        for batch in recorder
            .batches
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
        {
            for (k, v) in batch {
                rows.insert(k.clone(), v.as_str().map(str::to_owned));
            }
        }
        rows.into_iter()
            .filter_map(|(k, v)| Some((k, v?)))
            .collect()
    }

    #[tokio::test]
    async fn another_copy_reloads_exactly_what_was_written() {
        let recorder = Arc::new(Recorder::default());
        let first = store(recorder.clone(), vec![]);
        first
            .put_identity("1@s.whatsapp.net", [9; 32])
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        first
            .put_session("1@s.whatsapp.net", b"ratchet")
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        first
            .store_prekey(7, b"pk7", false)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        first
            .store_prekey(3, b"pk3", false)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        first
            .remove_prekey(3)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        first.create().await.unwrap_or_else(|e| panic!("{e}"));

        let second = store(recorder.clone(), persisted(&recorder));
        assert_eq!(
            second
                .load_identity("1@s.whatsapp.net")
                .await
                .ok()
                .flatten(),
            Some([9; 32])
        );
        assert_eq!(
            second
                .get_session("1@s.whatsapp.net")
                .await
                .ok()
                .flatten()
                .as_deref(),
            Some(&b"ratchet"[..])
        );
        assert_eq!(second.get_max_prekey_id().await.ok(), Some(7));
        assert!(second.load_prekey(3).await.ok().flatten().is_none());
        assert!(second.exists().await.unwrap_or(false));
        assert!(second.has_signal_state_for_user("1").await.unwrap_or(false));
        assert!(!second.has_signal_state_for_user("12").await.unwrap_or(true));
    }

    #[tokio::test]
    async fn node_gateway_rows_are_dropped_not_read() {
        let recorder = Arc::new(Recorder::default());
        let cipher = KeyCipher::from_bytes([3; 32]);
        let rows = vec![
            ("creds".to_owned(), cipher.encrypt("c1:creds", b"{}")),
            (
                "pre-key:1".to_owned(),
                cipher.encrypt("c1:pre-key:1", b"{}"),
            ),
        ];
        let s = store(recorder.clone(), rows);
        assert_eq!(s.key_count().await, 0);
        assert_eq!(s.drop_stale().await.ok(), Some(2));
        let written = recorder.batches.lock().unwrap_or_else(|e| e.into_inner());
        assert!(written[0].get("creds").is_some_and(Value::is_null));
    }

    #[tokio::test]
    async fn a_refused_write_changes_nothing_in_memory() {
        let recorder = Arc::new(Recorder::default());
        let s = store(recorder.clone(), vec![]);
        recorder
            .fail
            .store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(s.put_session("a", b"x").await.is_err());
        assert!(s.get_session("a").await.ok().flatten().is_none());
    }

    #[tokio::test]
    async fn lid_mapping_moves_the_phone_index() {
        let recorder = Arc::new(Recorder::default());
        let s = store(recorder, vec![]);
        let entry = |pn: &str| LidPnMappingEntry {
            lid: "100".into(),
            phone_number: pn.into(),
            created_at: 1,
            updated_at: 1,
            learning_source: "test".into(),
        };
        s.put_lid_mapping(&entry("911"))
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        s.put_lid_mapping(&entry("922"))
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert!(s.get_pn_mapping("911").await.ok().flatten().is_none());
        assert_eq!(
            s.get_pn_mapping("922").await.ok().flatten().map(|e| e.lid),
            Some("100".into())
        );
        assert_eq!(
            s.get_all_lid_mappings().await.map(|v| v.len()).ok(),
            Some(1)
        );
    }

    #[tokio::test]
    async fn sent_messages_expire_and_are_taken_once() {
        let s = store(Arc::new(Recorder::default()), vec![]);
        s.store_sent_message("c", "m1", b"payload")
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(
            s.take_sent_message("c", "m1")
                .await
                .ok()
                .flatten()
                .as_deref(),
            Some(&b"payload"[..])
        );
        assert!(
            s.take_sent_message("c", "m1")
                .await
                .ok()
                .flatten()
                .is_none()
        );
        s.store_sent_message("c", "m2", b"p")
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(
            s.delete_expired_sent_messages(now_secs() + 10).await.ok(),
            Some(1)
        );
    }

    #[tokio::test]
    async fn sender_key_devices_merge_and_prune() {
        let s = store(Arc::new(Recorder::default()), vec![]);
        s.set_sender_key_status("g", &[("a", true), ("b", false)])
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        s.set_sender_key_status("g", &[("b", true)])
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        s.delete_sender_key_device_rows(&["a"])
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(
            s.get_sender_key_devices("g").await.ok(),
            Some(vec![("b".to_owned(), true)])
        );
    }

    #[tokio::test]
    async fn msg_secret_expiry_merges() {
        let s = store(Arc::new(Recorder::default()), vec![]);
        let entry = |expires: i64, ts: i64| MsgSecretEntry {
            chat: "c".into(),
            sender: "s".into(),
            msg_id: "m".into(),
            secret: [1; 32],
            expires_at: expires,
            message_ts: ts,
        };
        s.put_msg_secrets(vec![entry(100, 5)])
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        s.put_msg_secrets(vec![entry(50, 9)])
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(
            s.get_msg_secret_with_ts("c", "s", "m")
                .await
                .ok()
                .flatten()
                .map(|r| r.1),
            Some(9)
        );
        assert_eq!(s.delete_expired_msg_secrets(99).await.ok(), Some(0));
        assert_eq!(s.delete_expired_msg_secrets(100).await.ok(), Some(1));
    }
}
