package dev.mivu;

/** A failure reported by the Mivu server, or a response that was not JSON. */
public final class MivuClientException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private final int status;
    private final String code;

    public MivuClientException(int status, String code, String message) {
        super(message);
        this.status = status;
        this.code = code;
    }

    /** The HTTP status of the response. */
    public int status() { return status; }

    /** The Mivu error code, such as {@code skill_access_denied} or {@code invalid_response}. */
    public String code() { return code; }
}
