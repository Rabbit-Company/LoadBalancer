const cache = caches.default;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const UNREACHABLE = new Set([502, 503, 521, 522, 523]);
const UNFINISHED = new Set([504, 520, 524]);

function getConfig(env) {
	return {
		// Health check settings
		healthCacheTTL: parseInt(env.HEALTH_CACHE_TTL || 15),
		healthCheckTimeout: parseInt(env.HEALTH_CHECK_TIMEOUT || 2000),

		// Caching settings
		userCacheTTL: parseInt(env.USER_CACHE_TTL || 30),
		kvCacheTTL: parseInt(env.KV_CACHE_TTL || 300),

		// Session persistence
		initialAssignmentTTL: parseInt(env.INITIAL_ASSIGNMENT_TTL || 3600),
		extendedAssignmentTTL: parseInt(env.EXTENDED_ASSIGNMENT_TTL || 3600),

		// Request settings
		requestTimeout: parseInt(env.REQUEST_TIMEOUT || 7000),
		maxFailoverAttempts: parseInt(env.MAX_FAILOVER_ATTEMPTS || 5),
		failoverRequestTimeout: parseInt(env.FAILOVER_REQUEST_TIMEOUT || 3000),

		// Error handling
		retryAfterSeconds: parseInt(env.RETRY_AFTER_SECONDS || 10),
		errorResponseOnFailure: env.ERROR_RESPONSE_ON_FAILURE !== "false",

		// Core settings
		origins: env.ORIGINS || [],
		weights: env.WEIGHTS || [],
		endpoint: env.ENDPOINT || "/health",
		balancingAlgo: parseInt(env.BALANCING_ALGO || 0),
	};
}

async function hash(message, encryption) {
	const msgUint8 = new TextEncoder().encode(message);
	const hashBuffer = await crypto.subtle.digest(encryption, msgUint8);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

function getRandomInt(max, min = 0) {
	min = Math.ceil(min);
	max = Math.floor(max);
	return Math.floor(Math.random() * (max - min)) + min;
}

function getWeightedRR(config, availableOrigins = null) {
	const origins = availableOrigins || config.origins;
	const weights = availableOrigins ? config.weights.filter((_, i) => availableOrigins.includes(config.origins[i])) : config.weights;

	let sum = 0;
	weights.forEach((w) => {
		sum += w;
	});

	let rnd = getRandomInt(sum);
	for (let i = 0; i < weights.length; i++) {
		if (rnd < weights[i]) return origins[i];
		rnd -= weights[i];
	}

	return origins[0];
}

function getRandomOrigin(config, availableOrigins = null) {
	const origins = availableOrigins || config.origins;
	if (config.balancingAlgo == 1) return getWeightedRR(config, availableOrigins);
	return origins[getRandomInt(origins.length)];
}

async function checkOriginHealth(origin, config, ctx) {
	const healthCheckUrl = origin + config.endpoint;
	const cachedHealth = await cache.match(healthCheckUrl);

	if (cachedHealth) {
		return await cachedHealth.json();
	}

	try {
		const response = await fetch(healthCheckUrl, {
			method: "GET",
			signal: AbortSignal.timeout(config.healthCheckTimeout),
		});

		const isHealthy = response.ok && (response.status === 200 || response.status === 429);

		// Cache health status for configured duration
		const healthStatus = { healthy: isHealthy, checkedAt: Date.now() };
		const cacheResponse = new Response(JSON.stringify(healthStatus));
		cacheResponse.headers.append("Cache-Control", `s-maxage=${config.healthCacheTTL}`);
		ctx.waitUntil(cache.put(healthCheckUrl, cacheResponse));

		return healthStatus;
	} catch (error) {
		// On error, mark as unhealthy
		const healthStatus = { healthy: false, checkedAt: Date.now(), error: error.message };
		const cacheResponse = new Response(JSON.stringify(healthStatus));
		cacheResponse.headers.append("Cache-Control", `s-maxage=${config.healthCacheTTL}`);
		ctx.waitUntil(cache.put(healthCheckUrl, cacheResponse));

		return healthStatus;
	}
}

async function getHealthyOrigins(config, ctx) {
	const healthChecks = await Promise.all(config.origins.map((origin) => checkOriginHealth(origin, config, ctx)));

	const healthyOrigins = config.origins.filter((origin, index) => healthChecks[index].healthy);

	// If no origins are healthy, return all origins as fallback
	return healthyOrigins.length > 0 ? healthyOrigins : config.origins;
}

function assignmentKey(request, hashedIP) {
	return `https://${new URL(request.url).host}/__assignment/${hashedIP}`;
}

function isSafe(request) {
	return SAFE_METHODS.has(request.method);
}

function shouldTryAnotherOrigin(request, status) {
	return UNREACHABLE.has(status) || (isSafe(request) && UNFINISHED.has(status));
}

function canRetryAfterError(request, error) {
	return isSafe(request) || error?.name !== "TimeoutError";
}

function forward(request, origin, body, timeout) {
	const url = new URL(request.url);
	const target = new Request(origin + url.pathname + url.search, {
		method: request.method,
		headers: request.headers,
		body,
		redirect: "manual",
	});

	return fetch(target, { signal: AbortSignal.timeout(timeout) });
}

function unavailable(config) {
	return new Response("All servers are currently unavailable. Please try again later.", {
		status: 503,
		headers: {
			"Retry-After": String(config.retryAfterSeconds),
			"Cache-Control": "no-cache, no-store, must-revalidate",
		},
	});
}

async function getUserOrigin(request, config, ctx, hashedIP) {
	let userOrigin = null;

	let cacheKey = assignmentKey(request, hashedIP);
	let res = await cache.match(cacheKey);
	if (res) userOrigin = await res.text();

	if (userOrigin == null) {
		const kvNamespace = ctx.env.KV;
		userOrigin = await kvNamespace.get(hashedIP, { cacheTtl: config.kvCacheTTL });
		if (userOrigin != null) {
			const healthStatus = await checkOriginHealth(userOrigin, config, ctx);
			if (!healthStatus.healthy) {
				userOrigin = null;
				ctx.waitUntil(kvNamespace.delete(hashedIP));
			} else {
				let nres = new Response(userOrigin);
				nres.headers.append("Cache-Control", `s-maxage=${config.userCacheTTL}`);
				ctx.waitUntil(cache.put(cacheKey, nres));
			}
		}
	}

	if (userOrigin == null) {
		const healthyOrigins = await getHealthyOrigins(config, ctx);
		userOrigin = getRandomOrigin(config, healthyOrigins);

		const kvNamespace = ctx.env.KV;
		await kvNamespace.put(hashedIP, userOrigin, {
			expirationTtl: config.initialAssignmentTTL,
		});
		let nres = new Response(userOrigin);
		nres.headers.append("Cache-Control", `s-maxage=${config.userCacheTTL}`);
		ctx.waitUntil(cache.put(cacheKey, nres));
	}

	return userOrigin;
}

async function fallbackServer(request, config, ctx, hashedIP, fbServer) {
	let cacheKey = assignmentKey(request, hashedIP);

	await cache.delete(cacheKey);

	const res = new Response(fbServer);
	res.headers.append("Cache-Control", `s-maxage=${config.userCacheTTL}`);
	ctx.waitUntil(cache.put(cacheKey, res));

	await ctx.env.KV.put(hashedIP, fbServer, {
		expirationTtl: config.initialAssignmentTTL,
	});
}

async function changeOrigin(request, config, ctx, hashedIP, userOrigin, body) {
	const healthyOrigins = await getHealthyOrigins(config, ctx);

	let alternativeOrigins = healthyOrigins.filter((origin) => origin !== userOrigin);

	if (alternativeOrigins.length === 0) {
		alternativeOrigins = config.origins.filter((origin) => origin !== userOrigin);
	}

	const attempts = Math.min(config.maxFailoverAttempts, alternativeOrigins.length);

	for (let i = 0; i < attempts; i++) {
		const newOrigin = alternativeOrigins[i];

		try {
			const response = await forward(request, newOrigin, body, config.failoverRequestTimeout);

			if (!shouldTryAnotherOrigin(request, response.status)) {
				await fallbackServer(request, config, ctx, hashedIP, newOrigin);
				return response;
			}
		} catch (error) {
			if (!canRetryAfterError(request, error)) break;
		}
	}

	if (config.errorResponseOnFailure || !isSafe(request)) return unavailable(config);
	return Response.redirect(getRandomOrigin(config));
}

export default {
	async fetch(request, env, ctx) {
		const config = getConfig(env);
		ctx.env = env;

		let date = new Date().toISOString().split("T")[0];
		let IP = request.headers.get("CF-Connecting-IP");
		let hashedIP = await hash("rabbitcompany" + IP + date, "SHA-256");
		let userOrigin = await getUserOrigin(request, config, ctx, hashedIP);

		const url = new URL(request.url);
		if (request.method === "GET" && url.pathname === "/" && url.search === "") return Response.redirect(userOrigin);

		const body = isSafe(request) ? null : await request.arrayBuffer();

		try {
			const response = await forward(request, userOrigin, body, config.requestTimeout);

			if (!shouldTryAnotherOrigin(request, response.status)) {
				ctx.waitUntil(
					env.KV.put(hashedIP, userOrigin, {
						expirationTtl: config.extendedAssignmentTTL,
					}),
				);

				return response;
			}
		} catch (error) {
			if (!canRetryAfterError(request, error)) return unavailable(config);
		}

		return await changeOrigin(request, config, ctx, hashedIP, userOrigin, body);
	},
};
