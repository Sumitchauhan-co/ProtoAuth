import { eq, and, gt } from "drizzle-orm";
import crypto from "crypto";
import jwt from "jsonwebtoken";

import { db } from "../../common/db/index.js";
import {
    applicationsTable,
    authCodesTable,
    refreshTokensTable,
    userApplicationsTable,
    usersTable,
} from "../../common/db/schema.js";
import apiError from "../../common/utils/apiError.js";
import {
    compareUserPassword,
    generateHashedToken,
    generateHashPassword,
    generateRefreshToken,
    generateToken,
} from "../auth/utils/token.js";
import { getUserForRefreshToken } from "../auth/auth.service.js";
import { PRIVATE_KEY, PUBLIC_KEY } from "./utils/cert.js";

// ==========================================
// Types
// ==========================================

interface SigninType {
    email: string;
    password: string;
}

interface SignupType {
    firstName: string;
    lastName: string;
    email: string;
    password: string;
}

interface SigninTypeQuery {
    response_type: string;
    client_id: string;
    redirect_uri: string;
    state?: string;
    scope?: string;
    nonce?: string;
    code_challenge?: string;
    code_challenge_method?: string;
}

interface IdTokenPayload {
    iss: string;
    sub: string;
    aud: string;
    exp: number;
    iat: number;
    nonce?: string;
    email?: string;
    name?: string;
    given_name?: string;
    family_name?: string | null;
}

interface TokenType {
    grant_type: string;
    client_id: string;
    client_secret?: string;
    code?: string;
    redirect_uri?: string;
    refresh_token?: string;
    code_verifier?: string;
}

interface RevocationType {
    token: string;
    token_type_hint?: "access_token" | "refresh_token";
    client_id: string;
    client_secret?: string;
}

// ==========================================
// Helpers
// ==========================================

const getIssuer = () =>
    process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 8000}`;

const OIDC_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const verifyClient = async (clientId: string) => {
    const [client] = await db
        .select()
        .from(applicationsTable)
        .where(eq(applicationsTable.clientId, clientId))
        .limit(1);

    if (!client || !client.isActive) {
        throw apiError.unauthorized("Invalid or inactive client");
    }

    return client;
};

const validateAuthorizationRequest = async (query: SigninTypeQuery) => {
    const {
        response_type,
        client_id,
        redirect_uri,
        code_challenge,
        code_challenge_method,
    } = query;

    if (!response_type || !client_id || !redirect_uri) {
        throw apiError.badRequest("Missing required fields");
    }

    if (response_type !== "code") {
        throw apiError.badRequest(
            `Unsupported response_type: "${response_type}". This server only supports "code".`,
        );
    }

    if (
        code_challenge &&
        code_challenge_method &&
        code_challenge_method !== "S256"
    ) {
        throw apiError.badRequest(
            `Unsupported code_challenge_method: "${code_challenge_method}". ProtoAuth requires "S256".`,
        );
    }

    const client = await verifyClient(client_id);

    if (!client.redirectUris.includes(redirect_uri)) {
        throw apiError.badRequest("Invalid redirect_uri");
    }

    return client;
};

const createAuthorizationCode = async (
    user: { id: string },
    query: SigninTypeQuery,
) => {
    const {
        client_id,
        redirect_uri,
        state,
        scope,
        nonce,
        code_challenge,
        code_challenge_method,
    } = query;
    const { token } = await generateToken();

    await db.insert(authCodesTable).values({
        code: token,
        userId: user.id,
        clientId: client_id,
        redirectUri: redirect_uri,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        scope: scope || "openid",
        nonce: nonce || null,
        codeChallenge: code_challenge || null,
        codeChallengeMethod: code_challenge
            ? code_challenge_method || "S256"
            : null,
    });

    const redirect = new URL(redirect_uri);
    redirect.searchParams.set("code", token);
    if (state) redirect.searchParams.set("state", state);

    return redirect;
};

// ==========================================
// Services
// ==========================================

export const signinService = async (
    { email, password }: SigninType,
    query: SigninTypeQuery,
) => {
    if (!email || !password) {
        throw apiError.badRequest("Missing required fields");
    }

    await validateAuthorizationRequest(query);

    const [user] = await db
        .select()
        .from(usersTable)
        .where(eq(usersTable.email, email.toLowerCase().trim()))
        .limit(1);

    if (!user) {
        const {
            response_type,
            client_id,
            redirect_uri,
            state,
            scope,
            nonce,
            code_challenge,
            code_challenge_method,
        } = query;
        const signupUrl = new URL(
            `${process.env.FRONTEND_URL}/o/authenticate/signup`,
        );
        signupUrl.searchParams.set("email", email);
        signupUrl.searchParams.set("response_type", response_type);
        signupUrl.searchParams.set("client_id", client_id);
        signupUrl.searchParams.set("redirect_uri", redirect_uri);

        if (state) signupUrl.searchParams.set("state", state);
        if (scope) signupUrl.searchParams.set("scope", scope);
        if (nonce) signupUrl.searchParams.set("nonce", nonce);
        if (code_challenge)
            signupUrl.searchParams.set("code_challenge", code_challenge);
        if (code_challenge_method)
            signupUrl.searchParams.set(
                "code_challenge_method",
                code_challenge_method,
            );

        return {
            redirectUrl: signupUrl,
            refreshToken: null,
            user: null,
        };
    }

    const isMatch = await compareUserPassword(password, user.password);
    if (!isMatch) {
        throw apiError.unauthorized("Invalid credentials");
    }

    const redirectUrl = await createAuthorizationCode(user, query);
    const refreshToken = await generateRefreshToken({
        id: user.id,
        role: user.role,
    });
    await db
        .update(usersTable)
        .set({ refreshToken: await generateHashedToken(refreshToken) })
        .where(eq(usersTable.id, user.id));

    const {
        password: _password,
        refreshToken: _storedRefreshToken,
        verificationToken: _verificationToken,
        resetPasswordToken: _resetPasswordToken,
        resetPasswordExpiry: _resetPasswordExpiry,
        ...publicUser
    } = user;
    return { redirectUrl, refreshToken, user: publicUser };
};

export const sessionSigninService = async (
    refreshToken: string,
    query: SigninTypeQuery,
) => {
    await validateAuthorizationRequest(query);
    const user = await getUserForRefreshToken(refreshToken);
    const redirectUrl = await createAuthorizationCode(user, query);
    const { refreshToken: _storedRefreshToken, ...publicUser } = user;

    return { redirectUrl, user: publicUser };
};

export const signupService = async (
    { email, password, firstName, lastName }: SignupType,
    query: SigninTypeQuery,
) => {
    if (!email || !password || !firstName) {
        throw apiError.badRequest("Missing required identity fields");
    }

    await validateAuthorizationRequest(query);

    const normalizedEmail = email.toLowerCase().trim();

    const [existingUser] = await db
        .select()
        .from(usersTable)
        .where(eq(usersTable.email, normalizedEmail))
        .limit(1);

    if (existingUser) {
        throw apiError.conflict("An account with this email already exists");
    }

    const hashedPassword = await generateHashPassword(password);

    const [newUser] = await db
        .insert(usersTable)
        .values({
            email: normalizedEmail,
            password: hashedPassword,
            firstName: firstName.trim(),
            lastName: lastName?.trim() || null,
        })
        .returning();

    if (!newUser) {
        throw apiError.internal("Failed to register user account");
    }

    const redirectUrl = await createAuthorizationCode(newUser, query);
    const refreshToken = await generateRefreshToken({
        id: newUser.id,
        role: newUser.role,
    });
    await db
        .update(usersTable)
        .set({ refreshToken: await generateHashedToken(refreshToken) })
        .where(eq(usersTable.id, newUser.id));

    const {
        password: _password,
        refreshToken: _storedRefreshToken,
        verificationToken: _verificationToken,
        resetPasswordToken: _resetPasswordToken,
        resetPasswordExpiry: _resetPasswordExpiry,
        ...publicUser
    } = newUser;
    return { redirectUrl, refreshToken, user: publicUser };
};

export const signoutService = async (id_token: string) => {
    if (!id_token) throw apiError.badRequest("Missing id_token");

    let decoded: { sub: string };
    try {
        decoded = jwt.verify(id_token, PUBLIC_KEY, {
            algorithms: ["RS256"],
        }) as { sub: string };
    } catch {
        throw apiError.unauthorized("Invalid or expired id_token");
    }

    const userId = decoded.sub;
    if (!userId) throw apiError.notFound("User not found");

    await db
        .update(usersTable)
        .set({ refreshToken: null })
        .where(eq(usersTable.id, userId));

    await db
        .delete(refreshTokensTable)
        .where(eq(refreshTokensTable.userId, userId));
};

export const tokenService = async (body: TokenType) => {
    const {
        grant_type,
        client_id,
        client_secret,
        code,
        redirect_uri,
        refresh_token,
        code_verifier,
    } = body;

    if (!grant_type) throw apiError.badRequest("Missing grant_type");

    const ISSUER = getIssuer();
    const now = Math.floor(Date.now() / 1000);

    if (grant_type === "authorization_code") {
        if (!code || !client_id || !redirect_uri) {
            throw apiError.badRequest("Missing required parameters");
        }

        const client = await verifyClient(client_id);

        // Verify client secret if configured on server (Confidential Client)
        if (client.clientSecret && client.clientSecret !== client_secret) {
            throw apiError.unauthorized("Invalid client_secret credentials");
        }

        return await db.transaction(async (tx) => {
            // 1. Fetch authorization code
            const [stored] = await tx
                .select()
                .from(authCodesTable)
                .where(eq(authCodesTable.code, code))
                .limit(1);

            if (!stored) {
                throw apiError.badRequest(
                    "Invalid or spent authorization code",
                );
            }

            // 2. Burn code immediately to prevent reuse / replay attacks
            await tx
                .delete(authCodesTable)
                .where(eq(authCodesTable.code, code));

            // 3. Validate code scope and expiry
            if (
                stored.clientId !== client_id ||
                stored.redirectUri !== redirect_uri
            ) {
                throw apiError.badRequest("Authorization parameter mismatch");
            }

            if (new Date() > stored.expiresAt) {
                throw apiError.badRequest("Authorization code expired");
            }

            // 4. PKCE Verification
            if (stored.codeChallenge) {
                if (!code_verifier) {
                    throw apiError.badRequest(
                        "Missing code_verifier parameter required for PKCE flow",
                    );
                }

                let calculatedChallenge = code_verifier;

                if (stored.codeChallengeMethod === "S256") {
                    calculatedChallenge = crypto
                        .createHash("sha256")
                        .update(code_verifier)
                        .digest("base64url");
                }

                // Timing-safe comparison to mitigate side-channel attacks
                const bufA = Buffer.from(calculatedChallenge);
                const bufB = Buffer.from(stored.codeChallenge);

                if (
                    bufA.length !== bufB.length ||
                    !crypto.timingSafeEqual(bufA, bufB)
                ) {
                    throw apiError.unauthorized(
                        "PKCE verification failed: Invalid code_verifier",
                    );
                }
            } else if (!client.clientSecret) {
                // Enforce PKCE for public clients without secrets
                throw apiError.badRequest(
                    "PKCE code_challenge is required for public clients",
                );
            }

            const [user] = await tx
                .select()
                .from(usersTable)
                .where(eq(usersTable.id, stored.userId))
                .limit(1);

            if (!user) throw apiError.notFound("User context not found");

            await tx
                .insert(userApplicationsTable)
                .values({ userId: user.id, clientId: client_id })
                .onConflictDoNothing();

            // Access Token
            const basePayload = {
                iss: ISSUER,
                sub: user.id,
                client_id,
                exp: now + 3600,
                scope: stored.scope,
            };

            const access_token = jwt.sign(basePayload, PRIVATE_KEY, {
                algorithm: "RS256",
            });

            // ID Token
            const idTokenPayload: IdTokenPayload = {
                iss: ISSUER,
                sub: user.id,
                aud: client_id,
                exp: now + 3600,
                iat: now,
            };

            if (stored.scope.includes("openid")) {
                if (stored.nonce) idTokenPayload.nonce = stored.nonce;
                if (stored.scope.includes("email"))
                    idTokenPayload.email = user.email;
                if (stored.scope.includes("profile")) {
                    idTokenPayload.name =
                        `${user.firstName} ${user.lastName || ""}`.trim();
                    idTokenPayload.given_name = user.firstName;
                    idTokenPayload.family_name = user.lastName;
                }
            }

            const id_token = jwt.sign(idTokenPayload, PRIVATE_KEY, {
                algorithm: "RS256",
            });

            // Refresh Token
            const { token: clearRefreshToken, hashedToken: secureRefreshHash } =
                await generateToken();

            await tx.insert(refreshTokensTable).values({
                token: secureRefreshHash,
                userId: user.id,
                clientId: client_id,
                expiresAt: new Date(Date.now() + OIDC_REFRESH_TOKEN_TTL_MS),
            });

            return {
                id_token,
                access_token,
                refresh_token: clearRefreshToken,
                token_type: "Bearer",
                expires_in: 3600,
            };
        });
    }

    if (grant_type === "refresh_token") {
        if (!refresh_token || !client_id) {
            throw apiError.badRequest("Missing parameters");
        }

        const client = await verifyClient(client_id);
        if (client.clientSecret && client.clientSecret !== client_secret) {
            throw apiError.unauthorized("Invalid client_secret credentials");
        }

        const targetLookupHash = await generateHashedToken(refresh_token);

        const [storedRefreshToken] = await db
            .select()
            .from(refreshTokensTable)
            .where(
                and(
                    eq(refreshTokensTable.token, targetLookupHash),
                    eq(refreshTokensTable.clientId, client_id),
                    gt(refreshTokensTable.expiresAt, new Date()),
                ),
            )
            .limit(1);

        let user;
        if (storedRefreshToken) {
            [user] = await db
                .select()
                .from(usersTable)
                .where(eq(usersTable.id, storedRefreshToken.userId))
                .limit(1);
        } else if (refresh_token.split(".").length !== 3) {
            [user] = await db
                .select()
                .from(usersTable)
                .where(eq(usersTable.refreshToken, targetLookupHash))
                .limit(1);
        }

        if (!user) {
            throw apiError.unauthorized("Invalid or expired refresh token");
        }

        const access_token = jwt.sign(
            {
                iss: ISSUER,
                sub: user.id,
                client_id,
                exp: now + 3600,
            },
            PRIVATE_KEY,
            { algorithm: "RS256" },
        );

        const idTokenPayload: IdTokenPayload = {
            iss: ISSUER,
            sub: user.id,
            aud: client_id,
            exp: now + 3600,
            iat: now,
            name: `${user.firstName} ${user.lastName || ""}`.trim(),
            email: user.email,
            given_name: user.firstName,
            family_name: user.lastName,
        };

        const id_token = jwt.sign(idTokenPayload, PRIVATE_KEY, {
            algorithm: "RS256",
        });

        const {
            token: newClearRefreshToken,
            hashedToken: newSecureRefreshHash,
        } = await generateToken();
        const nextTokenExpiry = new Date(Date.now() + OIDC_REFRESH_TOKEN_TTL_MS);

        if (storedRefreshToken) {
            const [rotatedToken] = await db
                .update(refreshTokensTable)
                .set({
                    token: newSecureRefreshHash,
                    expiresAt: nextTokenExpiry,
                })
                .where(
                    and(
                        eq(refreshTokensTable.id, storedRefreshToken.id),
                        eq(refreshTokensTable.token, targetLookupHash),
                        gt(refreshTokensTable.expiresAt, new Date()),
                    ),
                )
                .returning({ id: refreshTokensTable.id });

            if (!rotatedToken) {
                throw apiError.unauthorized("Invalid or expired refresh token");
            }
        } else {
            await db.insert(refreshTokensTable).values({
                token: newSecureRefreshHash,
                userId: user.id,
                clientId: client_id,
                expiresAt: nextTokenExpiry,
            });
        }

        return {
            id_token,
            access_token,
            refresh_token: newClearRefreshToken,
            token_type: "Bearer",
            expires_in: 3600,
        };
    }

    throw apiError.badRequest("Unsupported grant_type");
};

export const revocationService = async ({
    token,
    client_id,
    client_secret,
}: RevocationType) => {
    if (!token || !client_id) {
        throw apiError.badRequest("Missing required revocation parameters");
    }

    const client = await verifyClient(client_id);

    if (client.clientSecret && client_secret !== client.clientSecret) {
        throw apiError.unauthorized("Invalid client credentials");
    }

    const secureTokenLookupHash = await generateHashedToken(token);

    await db
        .delete(refreshTokensTable)
        .where(
            and(
                eq(refreshTokensTable.token, secureTokenLookupHash),
                eq(refreshTokensTable.clientId, client_id),
            ),
        );

    await db
        .update(usersTable)
        .set({ refreshToken: null })
        .where(eq(usersTable.refreshToken, secureTokenLookupHash));

    return true;
};

export const userInfoService = async (authHeader: string) => {
    if (!authHeader?.startsWith("Bearer ")) {
        throw apiError.unauthorized("Missing or invalid Authorization header");
    }

    const token = authHeader.substring(7).trim();
    if (!token) {
        throw apiError.unauthorized("Missing access token");
    }

    let payload: { sub: string };
    try {
        payload = jwt.verify(token, PUBLIC_KEY, {
            algorithms: ["RS256"],
        }) as { sub: string };
    } catch {
        throw apiError.unauthorized("Invalid or expired token");
    }

    const [user] = await db
        .select()
        .from(usersTable)
        .where(eq(usersTable.id, payload.sub))
        .limit(1);

    if (!user) throw apiError.notFound("User not found");

    return {
        sub: user.id,
        email: user.email,
        name: [user.firstName, user.lastName].filter(Boolean).join(" "),
    };
};
