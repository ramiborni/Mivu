<?php

declare(strict_types=1);

namespace Mivu;

/** A failure reported by the Mivu server, or a response that was not JSON. */
final class MivuException extends \RuntimeException
{
    public function __construct(
        public readonly int $status,
        public readonly string $errorCode,
        string $message,
    ) {
        parent::__construct($message);
    }

    /** The Mivu error code, such as skill_access_denied or invalid_response. */
    public function code(): string
    {
        return $this->errorCode;
    }
}
