import { pgDb } from '../postgresDatabase.js';
import { logger } from '../logger.js';
import { validateGuildConfigOrThrow } from '../schemas.js';

const MAX_PG_RETRIES = 5;
const PG_RETRY_DELAY_MS = 3000;

class DatabaseWrapper {
    constructor() {
        this.initialized = false;
        this.db = null;
        this.useFallback = false;
        this.connectionType = 'none';
        this.degradedModeWarningShown = false;
        this.degradedReason = null;
    }

    async initialize() {
        if (this.initialized) {
            return;
        }

        let lastError = null;

        for (let attempt = 1; attempt <= MAX_PG_RETRIES; attempt++) {
            try {
                logger.info(`Attempting to connect to PostgreSQL (attempt ${attempt}/${MAX_PG_RETRIES})...`);
                const pgConnected = await pgDb.connect();
                if (pgConnected) {
                    this.db = pgDb;
                    this.useFallback = false;
                    this.connectionType = 'postgresql';
                    this.degradedReason = null;
                    logger.info('✅ PostgreSQL Database initialized - using persistent database');
                    this.initialized = true;
                    return;
                }

                const pgFailure = pgDb.getLastFailure?.();
                if (pgFailure?.reason === 'SCHEMA_VERSION_MISMATCH') {
                    const schemaError = new Error(
                        `Schema version mismatch detected (${pgFailure.message}). Run migrations before startup.`,
                    );
                    schemaError.code = 'SCHEMA_VERSION_MISMATCH';
                    throw schemaError;
                }
            } catch (error) {
                lastError = error;
                logger.warn(`PostgreSQL connection attempt ${attempt} failed:`, error.message);

                if (error.code === 'SCHEMA_VERSION_MISMATCH') {
                    throw error;
                }
            }

            if (attempt < MAX_PG_RETRIES) {
                logger.info(`Retrying PostgreSQL connection in ${PG_RETRY_DELAY_MS / 1000}s...`);
                await new Promise((resolve) => setTimeout(resolve, PG_RETRY_DELAY_MS));
            }
        }

        this.degradedReason = 'POSTGRES_UNAVAILABLE';
        const fatalError = new Error(
            `Could not connect to PostgreSQL after ${MAX_PG_RETRIES} attempts. Refusing to fall back to in-memory storage to protect persistent data.${lastError ? ` Last error: ${lastError.message}` : ''}`,
        );
        fatalError.code = 'POSTGRES_UNAVAILABLE';
        throw fatalError;
    }

    async set(key, value, ttl = null) {
        if (typeof key === 'string' && /^guild:[^:]+:config$/.test(key)) {
            const guildId = key.split(':')[1];
            validateGuildConfigOrThrow(value, {
                guildId,
                errorCode: 'VALIDATION_FAILED',
            });
        }

        return this.db.set(key, value, ttl);
    }

    async get(key, defaultValue = null) {
        return this.db.get(key, defaultValue);
    }

    async delete(key) {
        return this.db.delete(key);
    }

    async list(prefix) {
        return this.db.list(prefix);
    }

    async exists(key) {
        if (this.db.exists) {
            return this.db.exists(key);
        }
        const value = await this.db.get(key);
        return value !== null;
    }

    async increment(key, amount = 1) {
        if (this.db.increment) {
            return this.db.increment(key, amount);
        }
        const current = await this.db.get(key, 0);
        const newValue = current + amount;
        await this.db.set(key, newValue);
        return newValue;
    }

    async decrement(key, amount = 1) {
        if (this.db.decrement) {
            return this.db.decrement(key, amount);
        }
        const current = await this.db.get(key, 0);
        const newValue = current - amount;
        await this.db.set(key, newValue);
        return newValue;
    }

    isDegraded() {
        return this.useFallback;
    }

    isAvailable() {
        return this.db && !this.useFallback;
    }

    getStatus() {
        return {
            initialized: this.initialized,
            connectionType: this.connectionType,
            isDegraded: this.useFallback,
            isAvailable: this.isAvailable(),
            degradedReason: this.degradedReason,
        };
    }

    getConnectionType() {
        return this.connectionType;
    }
}

export const db = new DatabaseWrapper();

export async function initializeDatabase() {
    try {
        logger.info('Initializing Database (PostgreSQL required)...');
        await db.initialize();
        logger.info('✅ Database initialized');
        return { db };
    } catch (error) {
        logger.error('❌ Database Initialization Error:', error);
        throw error;
    }
}

export async function getFromDb(key, defaultValue = null) {
    try {
        const value = await db.get(key);
        return value === null ? defaultValue : value;
    } catch (error) {
        logger.error(`Error getting value for key ${key}:`, error);
        return defaultValue;
    }
}

export async function setInDb(key, value, ttl = null) {
    try {
        await db.set(key, value, ttl);
        return true;
    } catch (error) {
        logger.error(`Error setting value for key ${key}:`, error);
        return false;
    }
}

export async function deleteFromDb(key) {
    try {
        await db.delete(key);
        return true;
    } catch (error) {
        logger.error(`Error deleting key ${key}:`, error);
        return false;
    }
}