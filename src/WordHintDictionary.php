<?php
declare(strict_types=1);

namespace KobunOcrTranslation;

/**
 * Word-hint dictionary recorded for an Omeka item.
 *
 * Items without a record use the worker's runtime default; 'none' turns the
 * hints off for the item. Translation requests carry the item's choice only
 * while the worker reports that dictionary as installed, so a dictionary that
 * was removed later never blocks a translation: the worker default applies.
 * Shared cached translations then depend on the item, not on who asked.
 */
final class WordHintDictionary
{
    public const TABLE = 'kobun_ocr_item_dictionary';
    /** Request key in item forms, batch edits and the Omeka API. */
    public const FIELD = 'kobun_ocr_word_hint_dictionary';
    public const NONE = 'none';
    /** Form value that removes the item's record (an empty batch value means "no change"). */
    public const DEFAULT = 'default';
    public const ROLES = ['global_admin', 'site_admin'];

    private static ?array $catalog = null;

    /** Catalog dictionaries from worker/models.json: id => ['name' => ..., 'scope' => ...]. */
    public static function catalog(): array
    {
        if (self::$catalog === null) {
            $data = json_decode((string) @file_get_contents(dirname(__DIR__) . '/worker/models.json'), true);
            self::$catalog = [];
            foreach ((array) ($data['dictionaries'] ?? []) as $entry) {
                if (is_array($entry) && is_string($entry['id'] ?? null)) {
                    self::$catalog[$entry['id']] = ['name' => (string) ($entry['name'] ?? $entry['id']),
                        'scope' => (string) ($entry['scope'] ?? '')];
                }
            }
        }
        return self::$catalog;
    }

    /** Normalise a submitted value to '' (worker default), 'none' or a catalog id. */
    public static function validate($value): string
    {
        if ($value === null || $value === '' || $value === self::DEFAULT) {
            return '';
        }
        if (!is_string($value) || ($value !== self::NONE && !isset(self::catalog()[$value]))) {
            throw new \InvalidArgumentException('語の手掛かりの辞書の指定が不正です。');
        }
        return $value;
    }

    public static function label(string $value): string
    {
        if ($value === '') {
            return '既定（実行環境の設定に従う）';
        }
        if ($value === self::NONE) {
            return '使わない';
        }
        $entry = self::catalog()[$value] ?? null;
        return $entry ? $entry['name'] . '（' . $entry['scope'] . '）' : $value;
    }

    /** Select options for an item form: form value => label. */
    public static function options(): array
    {
        $options = [self::DEFAULT => self::label(''), self::NONE => self::label(self::NONE)];
        foreach (array_keys(self::catalog()) as $id) {
            $options[$id] = self::label($id);
        }
        return $options;
    }

    public static function canManage($identity): bool
    {
        return $identity && in_array($identity->getRole(), self::ROLES, true);
    }

    public static function install($connection): void
    {
        $connection->executeStatement('CREATE TABLE IF NOT EXISTS ' . self::TABLE . ' ('
            . 'item_id INT NOT NULL, dictionary VARCHAR(64) NOT NULL, modified DATETIME NOT NULL, '
            . 'PRIMARY KEY(item_id), CONSTRAINT FK_KOBUN_OCR_ITEM_DICTIONARY FOREIGN KEY (item_id) '
            . 'REFERENCES item (id) ON DELETE CASCADE) '
            . 'DEFAULT CHARACTER SET utf8mb4 COLLATE `utf8mb4_unicode_ci` ENGINE = InnoDB');
    }

    public static function uninstall($connection): void
    {
        $connection->executeStatement('DROP TABLE IF EXISTS ' . self::TABLE);
    }

    /** The item's recorded choice, or '' when it uses the worker default. */
    public static function forItem($connection, int $itemId): string
    {
        $value = $connection->fetchOne('SELECT dictionary FROM ' . self::TABLE . ' WHERE item_id = ?', [$itemId]);
        return is_string($value) ? $value : '';
    }

    public static function save($connection, int $itemId, $value): void
    {
        $value = self::validate($value);
        $connection->transactional(static function ($connection) use ($itemId, $value): void {
            $connection->delete(self::TABLE, ['item_id' => $itemId]);
            if ($value !== '') {
                $connection->insert(self::TABLE, ['item_id' => $itemId, 'dictionary' => $value,
                    'modified' => gmdate('Y-m-d H:i:s')]);
            }
        });
    }

    /**
     * Request fields for a translation of the item: ['word_hint_dictionary' => ...] or [].
     *
     * @param callable(): array $listing the worker's GET /dictionaries
     */
    public static function requestFields(string $value, callable $listing): array
    {
        if ($value === '') {
            return [];
        }
        try {
            $listed = $listing();
        } catch (\Throwable $e) {
            // A stopped or older worker cannot confirm the dictionary; it keeps its default.
            return [];
        }
        if ($value === self::NONE) {
            return ['word_hint_dictionary' => self::NONE];
        }
        foreach ((array) ($listed['dictionaries'] ?? []) as $entry) {
            if (is_array($entry) && ($entry['id'] ?? null) === $value) {
                return !empty($entry['installed']) ? ['word_hint_dictionary' => $value] : [];
            }
        }
        return [];
    }
}
