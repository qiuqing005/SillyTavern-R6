/** Serializes full-settings saves and stops on an ambiguous write or revision conflict. */
export class SettingsSaveGuard {
    constructor({ post, read, onBlocked }) {
        this.post = post;
        this.read = read;
        this.onBlocked = onBlocked;
        this.revision = null;
        this.blocked = false;
        this.tail = Promise.resolve();
    }

    initialize(revision) {
        this.revision = typeof revision === 'string' && revision ? revision : null;
        this.blocked = false;
    }

    block(reason) {
        if (!this.blocked) {
            this.blocked = true;
            this.onBlocked(reason);
        }
        return { ok: false, reason };
    }

    save(serialized) {
        const run = async () => {
            if (this.blocked) return { ok: false, reason: 'blocked' };
            const expected = this.revision;
            try {
                const result = await this.post(serialized, expected);
                if (result.status === 409) return this.block('conflict');
                if (result.status === 428) return this.block('upgrade');
                if (!result.ok) throw new Error(`Settings save returned ${result.status}`);
                const data = await result.json();
                if (data.result !== 'ok') throw new Error('Settings save response did not confirm success');
                if (expected && (typeof data.settings_revision !== 'string' || !data.settings_revision)) {
                    throw new Error('Settings save response did not include a revision');
                }
                if (expected) this.revision = data.settings_revision;
                return { ok: true };
            } catch (error) {
                console.error('Could not confirm settings save', error);
                if (expected) {
                    try {
                        const current = await this.read();
                        if (typeof current.settings_revision === 'string' && current.settings_revision
                            && JSON.stringify(JSON.parse(current.settings)) === serialized) {
                            this.revision = current.settings_revision;
                            return { ok: true, recovered: true };
                        }
                    } catch (readError) {
                        console.error('Could not verify settings after save', readError);
                    }
                }
                return this.block('unconfirmed');
            }
        };
        const result = this.tail.then(run);
        this.tail = result.then(() => {}, () => {});
        return result;
    }
}
