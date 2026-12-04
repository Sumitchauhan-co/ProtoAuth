import type { CookieOptions, Request, Response } from 'express';
import jose from 'node-jose';
import { PUBLIC_KEY } from './utils/cert.js';
import apiResponse from '../../common/utils/apiResponse.js';
import apiError from '../../common/utils/apiError.js';
import { refreshCookieOptions } from '../../common/utils/authCookie.js';
import {
    revocationService,
    sessionSigninService,
    signinService,
    signoutService,
    signupService,
    tokenService,
    userInfoService,
} from './oidc.service.js';

const idTokenCookieOptions: CookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
};

const serviceDiscovery = (req: Request, res: Response) => {
    const ISSUER =
        process.env.BACKEND_URL || `http://localhost:${process.env.PORT}`;
    return res.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/o/authenticate`,
        token_endpoint: `${ISSUER}/o/token`,
        userinfo_endpoint: `${ISSUER}/o/userinfo`,
        revocation_endpoint: `${ISSUER}/o/revoke`,
        jwks_uri: `${ISSUER}/.well-known/jwks.json`,
        scopes_supported: ['openid', 'profile', 'email'],
        response_types_supported: ['code'],
        id_token_signing_alg_values_supported: ['RS256'],
        claims_supported: [
            'iss',
            'sub',
            'aud',
            'exp',
            'iat',
            'name',
            'given_name',
            'family_name',
            'email',
        ],
    });
};

const jwks = async (req: Request, res: Response) => {
    const key = await jose.JWK.asKey(PUBLIC_KEY, 'pem');
    return res.json({ keys: [key.toJSON()] });
};

const authenticate = async (req: Request, res: Response) => {
    const queryString = new URLSearchParams(req.query as any).toString();

    const redirectUrl = queryString
        ? `${process.env.FRONTEND_URL}/o/authenticate?${queryString}`
        : `${process.env.FRONTEND_URL}/o/authenticate`;

    return res.redirect(redirectUrl);
};

const signin = async (req: Request, res: Response) => {
    const {
        response_type,
        client_id,
        redirect_uri,
        state,
        scope,
        nonce,
        code_challenge,
        code_challenge_method,
    } = req.body;

    if (!response_type || !client_id || !redirect_uri) {
        throw apiError.badRequest('Invalid or missing OIDC parameters');
    }

    const result = await signinService(req.body, {
        response_type,
        client_id,
        redirect_uri,
        state,
        scope,
        nonce,
        code_challenge,
        code_challenge_method,
    });

    if (!result) {
        throw apiError.badRequest('Failed to generate redirect URL');
    }

    if (result.refreshToken) {
        res.cookie('refreshToken', result.refreshToken, refreshCookieOptions);
    }

    return apiResponse.ok(res, 'Successfully authenticated ', {
        redirectUrl: result.redirectUrl.toString(),
        user: result.user,
    });
};

const sessionSignin = async (req: Request, res: Response) => {
    const refreshToken = req.cookies?.refreshToken;
    if (!refreshToken) {
        throw apiError.unauthorized('No active session found');
    }

    const result = await sessionSigninService(refreshToken, req.body);

    return apiResponse.ok(res, 'Existing session authenticated', {
        redirectUrl: result.redirectUrl.toString(),
        user: result.user,
    });
};

const signup = async (req: Request, res: Response) => {
    const {
        response_type,
        client_id,
        redirect_uri,
        state,
        scope,
        nonce,
        code_challenge,
        code_challenge_method,
    } = req.body;

    if (!response_type || !client_id || !redirect_uri) {
        throw apiError.badRequest('Invalid or missing OIDC parameters');
    }

    const result = await signupService(req.body, {
        response_type,
        client_id,
        redirect_uri,
        state,
        scope,
        nonce,
        code_challenge,
        code_challenge_method,
    });

    if (!result) {
        throw apiError.badRequest('Failed to generate redirect URL');
    }

    res.cookie('refreshToken', result.refreshToken, refreshCookieOptions);

    return apiResponse.created(
        res,
        'Successfully created and authorized account',
        {
            redirectUrl: result.redirectUrl.toString(),
            user: result.user,
        },
    );
};

const signout = async (req: Request, res: Response) => {
    const id_token = req.query.id_token;
    const redirect_uri = req.query.redirect_uri;

    if (!redirect_uri) {
        throw apiError.badRequest('Missing redirect_uri');
    }

    if (typeof redirect_uri !== 'string') {
        throw apiError.badRequest('Invalid redirect_uri format');
    }

    if (!id_token) {
        throw apiError.badRequest('Missing id_token');
    }

    if (typeof id_token !== 'string') {
        throw apiError.badRequest('Invalid id_token format');
    }

    await signoutService(id_token);

    res.clearCookie('refreshToken', refreshCookieOptions);

    res.clearCookie('idToken', idTokenCookieOptions);

    return res.redirect(redirect_uri);
};

const token = async (req: Request, res: Response) => {
    const result = await tokenService(req.body);

    if (!result) {
        throw apiError.notFound('token details missing');
    }

    res.cookie('idToken', result.id_token, idTokenCookieOptions);

    return apiResponse.ok(res, 'Successfully created token', result);
};

const revoke = async (req: Request, res: Response) => {
    const { token, client_id, client_secret } = req.body;

    if (!token) {
        throw apiError.badRequest('Missing required parameter: token');
    }
    if (!client_id) {
        throw apiError.badRequest('Missing required parameter: client_id');
    }

    await revocationService({
        token,
        client_id,
        client_secret,
    });

    return apiResponse.ok(res, 'Successfully revoked token');
};

const userInfo = async (req: Request, res: Response) => {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
        throw apiError.notFound('authentication header missing');
    }

    const user = await userInfoService(authHeader);

    if (!user) {
        throw apiError.notFound('token details missing');
    }

    return apiResponse.ok(res, 'Successfully created token', user);
};

export default {
    serviceDiscovery,
    jwks,
    authenticate,
    signin,
    sessionSignin,
    signup,
    signout,
    token,
    revoke,
    userInfo,
};
