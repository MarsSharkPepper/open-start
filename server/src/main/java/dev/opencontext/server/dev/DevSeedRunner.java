package dev.opencontext.server.dev;

import dev.opencontext.server.auth.ApiKey;
import dev.opencontext.server.auth.ApiKeyRepository;
import dev.opencontext.server.auth.KeyHashing;
import dev.opencontext.server.user.User;
import dev.opencontext.server.user.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.CommandLineRunner;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

import java.time.Instant;

/**
 * Dev-only seed: ensures a user + active api key exist so the client can be
 * pointed at localhost without manual SQL. Active only under the {@code dev}
 * profile ({@code --spring.profiles.active=dev}).
 */
@Component
@Profile("dev")
public class DevSeedRunner implements CommandLineRunner {

    private static final Logger log = LoggerFactory.getLogger(DevSeedRunner.class);

    /** Hardcoded key for local development only. Never use in production. */
    public static final String DEV_API_KEY = "sk-oc-dev-00000000000000000000000000000000";

    private final UserRepository userRepository;
    private final ApiKeyRepository apiKeyRepository;

    public DevSeedRunner(UserRepository userRepository, ApiKeyRepository apiKeyRepository) {
        this.userRepository = userRepository;
        this.apiKeyRepository = apiKeyRepository;
    }

    @Override
    public void run(String... args) {
        String hash = KeyHashing.sha256Hex(DEV_API_KEY);
        if (apiKeyRepository.findByKeyHashAndRevokedAtIsNull(hash).isPresent()) {
            log.info("dev api key already present: {}", DEV_API_KEY);
            return;
        }
        User user = userRepository.save(new User(Instant.now()));
        apiKeyRepository.save(new ApiKey(user.getId(), hash, "dev"));
        log.info("seeded dev user id={} with api key: {}", user.getId(), DEV_API_KEY);
    }
}
