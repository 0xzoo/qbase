-- 0083: user signers on Hypersnap (gasless KEY_ADD, FIP-266).
--
-- A row with provider = 'hypersnap' is an Ed25519 key qbase holds for a
-- person, authorised by their custody wallet. public_key is the key,
-- signer_uuid is 'hs:<public key>', and sealed_key is the private half as a
-- SecretBox envelope (ANSWER_KEKS), bound to the fid and the public key.
-- Rows from the retired signer service (provider 'neynar') and Snapchain rows leave it NULL.
ALTER TABLE user_signers ADD COLUMN sealed_key TEXT;
