#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
    ToolSchema,
} from "@modelcontextprotocol/sdk/types.js";
import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { promisify } from "util";
import zlib from "zlib";

// WBI signature implementation
const MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
    61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
    36, 20, 34, 44, 52
];

interface WbiKeys {
    img_key: string;
    sub_key: string;
}

interface CacheConfig {
    enabled: boolean;
    directory: string;
    prioritizeCache: boolean;
}

let cachedWbiKeys: { keys: WbiKeys; timestamp: number } | null = null;

class BilibiliAPI {
    private cookies: string;
    private userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    private cacheConfig: CacheConfig;

    constructor() {
        // Get cookies from environment variables
        this.cookies = this.buildCookieString();

        // Initialize cache configuration
        this.cacheConfig = {
            enabled: process.env.BILIBILI_CACHE_ENABLED !== 'false', // Default enabled
            directory: process.env.BILIBILI_CACHE_DIR || './bilibili_cache',
            prioritizeCache: process.env.BILIBILI_PRIORITIZE_CACHE !== 'false' // Default prioritize cache
        };
    }

    // ================================
    // MCP TOOL IMPLEMENTATIONS
    // ================================

    // Get all CIDs for a video - MCP Tool: get_video_cids
    async getVideoCids(identifier: string): Promise<any> {
        const videoInfo = await this.getVideoInfo(identifier, true); // Force raw JSON response
        if (videoInfo.code !== 0) {
            return {
                code: videoInfo.code,
                message: videoInfo.message,
                data: null
            };
        }

        const pages = videoInfo.data.pages || [];
        const cids = pages.map((page: any) => ({
            cid: page.cid,
            page: page.page,
            part: page.part,
            duration: page.duration,
            dimension: page.dimension
        }));

        return {
            code: 0,
            message: "0",
            data: {
                bvid: videoInfo.data.bvid,
                title: videoInfo.data.title,
                total_parts: pages.length,
                cids: cids
            }
        };
    }



    // Get content transcription - MCP Tool: get_content_transcription
    async getContentTranscription(identifier: string): Promise<any> {
        const bvid = identifier.startsWith('BV') ? identifier : `BV${identifier}`;

        // Check if LLM is configured
        const endpoint = process.env.BILIBILI_LLM_ENDPOINT;
        const model = process.env.BILIBILI_LLM_MODEL;
        const apiKey = process.env.BILIBILI_LLM_API_KEY;

        if (!endpoint || !model || !apiKey) {
            return {
                code: -1,
                message: "LLM configuration missing. Please set BILIBILI_LLM_ENDPOINT, BILIBILI_LLM_MODEL, and BILIBILI_LLM_API_KEY environment variables.",
                data: null
            };
        }

        const cacheDir = this.getVideoCacheDir(bvid);

        // Check if transcription is already cached
        if (this.cacheConfig.prioritizeCache) {
            const cachedTranscription = await this.readCacheFile(path.join(cacheDir, 'transcription.txt'));
            if (cachedTranscription) {
                return {
                    code: 0,
                    message: "0",
                    data: {
                        transcription: cachedTranscription,
                        source: 'cache'
                    }
                };
            }
        }

        // Ensure subtitles are available first
        let subtitleContent = await this.readCacheFile(path.join(cacheDir, 'subtitles.txt'));

        if (!subtitleContent) {
            // Subtitles not cached, get them first
            const subtitleResult = await this.getVideoSubtitles(identifier);
            if (subtitleResult.code !== 0 || !subtitleResult.data?.subtitle_content) {
                return {
                    code: -1,
                    message: "No subtitles available for transcription",
                    data: null
                };
            }
            subtitleContent = subtitleResult.data.subtitle_content;
        }

        // Generate transcription using LLM
        const transcription = await this.sanitizeSubtitles(subtitleContent!);

        if (!transcription) {
            return {
                code: -1,
                message: "Failed to generate content transcription",
                data: null
            };
        }

        // Cache the transcription
        const actualCacheDir = await this.ensureVideoCacheDir(bvid);
        await this.writeCacheFile(path.join(actualCacheDir, 'transcription.txt'), transcription);

        return {
            code: 0,
            message: "0",
            data: {
                transcription: transcription,
                source: 'generated'
            }
        };
    }





    // Get video info - MCP Tool: get_video_info
    async getVideoInfo(identifier: string, raw: boolean = false): Promise<any> {
        const bvid = identifier.startsWith('BV') ? identifier : `BV${identifier}`;

        // Check cache first if prioritizing cache
        if (this.cacheConfig.prioritizeCache) {
            const cacheDir = this.getVideoCacheDir(bvid);
            const cachedInfo = await this.readCacheFile(path.join(cacheDir, 'video_info.json'));
            if (cachedInfo) {
                try {
                    return JSON.parse(cachedInfo);
                } catch {
                    // Continue to API if cache is corrupted
                }
            }
        }

        const params: Record<string, string | number> = {};

        if (identifier.startsWith('BV')) {
            params.bvid = identifier;
        } else if (identifier.startsWith('av') || /^\d+$/.test(identifier)) {
            params.aid = identifier.replace('av', '');
        } else {
            throw new Error('Invalid video identifier. Use BV ID (e.g., BV1xV4y1A7NC) or AV ID (e.g., av123456)');
        }

        const result = await this.request('https://api.bilibili.com/x/web-interface/wbi/view', params, true);

        // Cache the result
        if (result.code === 0) {
            const actualBvid = result.data.bvid;
            const cacheDir = await this.ensureVideoCacheDir(actualBvid);
            await this.cacheJsonResponse(cacheDir, 'video_info.json', result);

            // Extract and cache info markdown
            const infoMarkdown = this.extractVideoInfoMarkdown(result);
            if (infoMarkdown) {
                await this.writeCacheFile(path.join(cacheDir, 'info.md'), infoMarkdown);
            }
        }

        // Return markdown format if raw is false and we have the processed version
        if (!raw && result.code === 0) {
            const cacheDir = this.getVideoCacheDir(result.data.bvid);
            const infoMarkdown = await this.readCacheFile(path.join(cacheDir, 'info.md'));
            if (infoMarkdown) {
                return infoMarkdown;
            }
        }

        return result;
    }

    // Get video subtitles - MCP Tool: get_video_subtitles
    async getVideoSubtitles(identifier: string, cid?: string, raw: boolean = false): Promise<any> {
        const bvid = identifier.startsWith('BV') ? identifier : `BV${identifier}`;

        // Check cache first if prioritizing cache
        if (this.cacheConfig.prioritizeCache) {
            const cacheDir = this.getVideoCacheDir(bvid);
            const cachedSubtitles = await this.readCacheFile(path.join(cacheDir, 'subtitles.txt'));
            if (cachedSubtitles) {
                if (raw) {
                    // Return formatted response with cached subtitle content
                    return {
                        code: 0,
                        message: "0",
                        data: {
                            subtitle_content: cachedSubtitles,
                            source: 'cache'
                        }
                    };
                } else {
                    // Return just the text content for non-raw requests
                    return cachedSubtitles;
                }
            }
        }

        // First get video info to obtain cid if not provided
        if (!cid) {
            const videoInfo = await this.getVideoInfo(identifier, true); // Force raw JSON response
            if (videoInfo.code !== 0) {
                throw new Error(`Failed to get video info: ${videoInfo.message}`);
            }
            cid = videoInfo.data.cid.toString();
        }

        const params: Record<string, string | number> = {};

        if (identifier.startsWith('BV')) {
            params.bvid = identifier;
        } else if (identifier.startsWith('av') || /^\d+$/.test(identifier)) {
            params.aid = identifier.replace('av', '');
        }

        params.cid = cid as string;

        const result = await this.request('https://api.bilibili.com/x/player/wbi/v2', params, true);

        // Download and cache subtitle content if available
        if (result.code === 0 && result.data?.subtitle?.subtitles?.length > 0) {
            const firstSubtitle = result.data.subtitle.subtitles[0];
            const subtitleContent = await this.downloadSubtitleContent(firstSubtitle.subtitle_url);

            if (subtitleContent) {
                const actualBvid = params.bvid as string || bvid;
                const cacheDir = await this.ensureVideoCacheDir(actualBvid);
                await this.writeCacheFile(path.join(cacheDir, 'subtitles.txt'), subtitleContent);
                await this.cacheJsonResponse(cacheDir, 'subtitle_info.json', result);

                // Add subtitle content to response
                result.data.subtitle_content = subtitleContent;
                
                // Return just the text content for non-raw requests
                if (!raw) {
                    return subtitleContent;
                }
            }
        }

        return result;
    }

    // Get subtitle content - MCP Tool: get_subtitle_content
    async getSubtitleContent(subtitleUrl: string): Promise<any> {
        const fullUrl = subtitleUrl.startsWith('//') ? 'https:' + subtitleUrl : subtitleUrl;

        const response = await fetch(fullUrl, {
            headers: {
                'User-Agent': this.userAgent,
                'Referer': 'https://www.bilibili.com/'
            }
        });

        return await response.json();
    }

    // Get AI summary - MCP Tool: get_ai_summary
    async getAISummary(identifier: string, cid?: string, upMid?: string): Promise<any> {
        const bvid = identifier.startsWith('BV') ? identifier : `BV${identifier}`;

        // Check cache first if prioritizing cache
        if (this.cacheConfig.prioritizeCache) {
            const cacheDir = this.getVideoCacheDir(bvid);
            const cachedSummary = await this.readCacheFile(path.join(cacheDir, 'summary.md'));
            if (cachedSummary) {
                // Return formatted response with cached summary
                return {
                    code: 0,
                    message: "0",
                    data: {
                        model_result: {
                            summary: cachedSummary,
                            source: 'cache'
                        }
                    }
                };
            }
        }

        // Get video info if cid or upMid not provided
        if (!cid || !upMid) {
            const videoInfo = await this.getVideoInfo(identifier, true); // Force raw JSON response
            if (videoInfo.code !== 0) {
                throw new Error(`Failed to get video info: ${videoInfo.message}`);
            }
            cid = cid || videoInfo.data.cid.toString();
            upMid = upMid || videoInfo.data.owner.mid.toString();
        }

        const params: Record<string, string | number> = { cid: cid as string, up_mid: upMid as string };

        if (identifier.startsWith('BV')) {
            params.bvid = identifier;
        } else if (identifier.startsWith('av') || /^\d+$/.test(identifier)) {
            params.aid = identifier.replace('av', '');
        }

        const result = await this.request('https://api.bilibili.com/x/web-interface/view/conclusion/get', params, true);

        // Extract and cache summary text if available
        if (result.code === 0) {
            const actualBvid = params.bvid as string || bvid;
            const cacheDir = await this.ensureVideoCacheDir(actualBvid);

            // Extract and cache summary markdown
            const summaryText = this.extractAISummaryText(result);
            if (summaryText) {
                await this.writeCacheFile(path.join(cacheDir, 'summary.md'), summaryText);
            }

            // Extract and cache subtitle content if available in AI summary response
            const subtitleContent = this.extractSubtitleFromAISummary(result);
            if (subtitleContent) {
                await this.writeCacheFile(path.join(cacheDir, 'subtitles.txt'), subtitleContent);
            }

            await this.cacheJsonResponse(cacheDir, 'ai_summary.json', result);
        }

        return result;
    }

    // Search videos - MCP Tool: search_videos
    async searchVideos(keyword: string, page = 1, limit = 5, raw = false): Promise<any> {
        const params = { search_type: 'video', keyword, page };
        const result = await this.request('https://api.bilibili.com/x/web-interface/wbi/search/type', params, true);
        
        if (raw) {
            return result;
        }
        
        // Process and return clean video results
        return this.extractVideoSearchResults(result, limit);
    }

    // Search articles - MCP Tool: search_articles
    async searchArticles(keyword: string, page = 1, limit = 5, raw = false): Promise<any> {
        const params = { search_type: 'article', keyword, page };
        const result = await this.request('https://api.bilibili.com/x/web-interface/wbi/search/type', params, true);
        
        if (raw) {
            return result;
        }
        
        // Process and return clean article results
        return this.extractArticleSearchResults(result, limit);
    }

    // Get user info - MCP Tool: get_user_info
    async getUserInfo(mid: string): Promise<any> {
        const params = { mid };
        return await this.request('https://api.bilibili.com/x/space/wbi/acc/info', params, true);
    }

    // Get video comments - MCP Tool: get_video_comments
    async getVideoComments(identifier: string, page = 1, pageSize = 20, sort = 0, raw: boolean = false): Promise<any> {
        const bvid = identifier.startsWith('BV') ? identifier : `BV${identifier}`;
        
        // Check cache first if prioritizing cache
        if (this.cacheConfig.prioritizeCache) {
            const cacheDir = this.getVideoCacheDir(bvid);
            const cacheKey = `comments_p${page}_ps${pageSize}_s${sort}.json`;
            const cachedComments = await this.readCacheFile(path.join(cacheDir, cacheKey));
            if (cachedComments) {
                try {
                    return JSON.parse(cachedComments);
                } catch {
                    // Continue to API if cache is corrupted
                }
            }
        }

        // Get video info to obtain the correct AID
        const videoInfo = await this.getVideoInfo(identifier, true); // Force raw JSON response
        if (videoInfo.code !== 0) {
            throw new Error(`Failed to get video info for comments: ${videoInfo.message}`);
        }

        const oid = videoInfo.data.aid.toString();
        const params = { type: 1, oid, pn: page, ps: pageSize, sort };
        const result = await this.request('https://api.bilibili.com/x/v2/reply', params);

        // Cache the result
        if (result.code === 0) {
            const actualBvid = videoInfo.data.bvid;
            const cacheDir = await this.ensureVideoCacheDir(actualBvid);
            const cacheKey = `comments_p${page}_ps${pageSize}_s${sort}.json`;
            await this.cacheJsonResponse(cacheDir, cacheKey, result);

            // Generate and cache comments markdown for the first page (most important)
            if (page === 1) {
                const commentsMarkdown = this.extractCommentsMarkdown(result, videoInfo);
                await this.writeCacheFile(path.join(cacheDir, 'comments.md'), commentsMarkdown);
            }
        }

        // Return markdown format if raw is false and we have the processed version (only for first page)
        if (!raw && result.code === 0 && page === 1) {
            const cacheDir = this.getVideoCacheDir(videoInfo.data.bvid);
            const commentsMarkdown = await this.readCacheFile(path.join(cacheDir, 'comments.md'));
            if (commentsMarkdown) {
                return commentsMarkdown;
            }
        }

        return result;
    }

    // Get video danmaku - MCP Tool: get_video_danmaku
    async getVideoDanmaku(identifier: string, bvid?: string, raw: boolean = false): Promise<any> {
        let cid: string;
        let actualBvid: string | undefined = bvid;

        // Check if identifier is a CID (numeric) or BVID
        if (/^\d+$/.test(identifier)) {
            // It's a CID
            cid = identifier;
        } else if (identifier.startsWith('BV') || identifier.startsWith('av') || /^av\d+$/.test(identifier)) {
            // It's a BVID/AV, get the first CID
            const videoInfo = await this.getVideoInfo(identifier, true); // Force raw JSON response
            if (videoInfo.code !== 0) {
                throw new Error(`Failed to get video info for danmaku: ${videoInfo.message}`);
            }
            
            if (!videoInfo.data.pages || videoInfo.data.pages.length === 0) {
                throw new Error('No video parts found');
            }
            
            cid = videoInfo.data.pages[0].cid.toString();
            actualBvid = videoInfo.data.bvid;
        } else {
            throw new Error('Invalid identifier. Provide either a CID (numeric) or BVID/AV ID');
        }
        // Check cache first if prioritizing cache
        if (this.cacheConfig.prioritizeCache) {
            const cidDir = this.getCidCacheDir(cid);
            
            if (raw) {
                // Return raw XML if raw flag is true
                const cachedDanmaku = await this.readCacheFile(path.join(cidDir, 'danmaku.xml'));
                if (cachedDanmaku) {
                    return cachedDanmaku;
                }
            } else {
                // Return markdown if raw flag is false
                const cachedMarkdown = await this.readCacheFile(path.join(cidDir, 'danmaku.md'));
                if (cachedMarkdown) {
                    return cachedMarkdown;
                }
                // Fallback to XML if no markdown available
                const cachedDanmaku = await this.readCacheFile(path.join(cidDir, 'danmaku.xml'));
                if (cachedDanmaku) {
                    // Generate markdown on the fly
                    const danmakuMarkdown = this.extractDanmakuMarkdown(cachedDanmaku);
                    await this.writeCacheFile(path.join(cidDir, 'danmaku.md'), danmakuMarkdown);
                    return danmakuMarkdown;
                }
            }
        }

        try {
            const response = await fetch(`https://comment.bilibili.com/${cid}.xml`, {
                headers: {
                    'User-Agent': this.userAgent,
                    'Accept-Encoding': 'deflate, gzip',
                    'Referer': 'https://www.bilibili.com/'
                }
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }

            // Get the response as ArrayBuffer first
            const buffer = await response.arrayBuffer();
            
            // Try to decompress if needed
            let xmlContent: string;
            try {
                // Try deflate decompression first
                const decompressed = await promisify(zlib.inflate)(Buffer.from(buffer));
                xmlContent = decompressed.toString('utf-8');
            } catch {
                try {
                    // Try gzip decompression
                    const decompressed = await promisify(zlib.gunzip)(Buffer.from(buffer));
                    xmlContent = decompressed.toString('utf-8');
                } catch {
                    // If decompression fails, treat as plain text
                    xmlContent = Buffer.from(buffer).toString('utf-8');
                }
            }

            // Cache the result in CID-specific directory
            if (xmlContent && xmlContent.includes('<i>')) {
                const cidDir = await this.ensureCidCacheDir(cid);
                await this.writeCacheFile(path.join(cidDir, 'danmaku.xml'), xmlContent);

                // Generate and cache danmaku markdown
                const danmakuMarkdown = this.extractDanmakuMarkdown(xmlContent);
                await this.writeCacheFile(path.join(cidDir, 'danmaku.md'), danmakuMarkdown);

                // Try to find and link the corresponding BVID
                const finalBvid = actualBvid || await this.findBvidForCid(cid);
                if (finalBvid) {
                    await this.linkCidToVideo(cid, finalBvid);
                }
            }

            // Return markdown format if raw is false and we have the processed version
            if (!raw && xmlContent && xmlContent.includes('<i>')) {
                const cidDir = this.getCidCacheDir(cid);
                const danmakuMarkdown = await this.readCacheFile(path.join(cidDir, 'danmaku.md'));
                if (danmakuMarkdown) {
                    return danmakuMarkdown;
                }
            }

            return xmlContent;
        } catch (error) {
            console.error(`Failed to fetch danmaku for CID ${cid}:`, error);
            throw error;
        }
    }

    // Get article - MCP Tool: get_article
    async getArticle(cvid: string, raw: boolean = false): Promise<any> {
        const normalizedCvid = cvid.startsWith('cv') ? cvid : `cv${cvid}`;

        if (raw) {
            // Check cache first if prioritizing cache
            if (this.cacheConfig.prioritizeCache) {
                const cacheDir = this.getArticleCacheDir(normalizedCvid);
                const cachedInfo = await this.readCacheFile(path.join(cacheDir, 'article_info.json'));
                if (cachedInfo) {
                    try {
                        return JSON.parse(cachedInfo);
                    } catch {
                        // Continue to API if cache is corrupted
                    }
                }
            }

            const params = { id: cvid.replace('cv', '') };
            const result = await this.request('https://api.bilibili.com/x/article/viewinfo', params);

            // Cache the result
            if (result.code === 0) {
                const cacheDir = await this.ensureArticleCacheDir(normalizedCvid);
                await this.cacheJsonResponse(cacheDir, 'article_info.json', result);
            }

            return result;
        } else {
            // Use JinaAI reader for content extraction
            return await this.getArticleContent(normalizedCvid);
        }
    }

    // Get current logged-in user info - MCP Tool: get_current_user_info
    async getCurrentUserInfo(): Promise<any> {
        return await this.request('https://api.bilibili.com/x/web-interface/nav');
    }

    // ================================
    // HELPER FUNCTIONS - CACHE MANAGEMENT
    // ================================

    private async ensureCacheDir(): Promise<void> {
        if (!this.cacheConfig.enabled) return;

        try {
            await fs.access(this.cacheConfig.directory);
        } catch {
            await fs.mkdir(this.cacheConfig.directory, { recursive: true });
        }
    }

    private getVideoCacheDir(bvid: string): string {
        return path.join(this.cacheConfig.directory, 'bvid', bvid);
    }

    private getArticleCacheDir(cvid: string): string {
        return path.join(this.cacheConfig.directory, 'cvid', cvid);
    }

    private async ensureVideoCacheDir(bvid: string): Promise<string> {
        if (!this.cacheConfig.enabled) return '';

        await this.ensureCacheDir();
        const videoDir = this.getVideoCacheDir(bvid);

        try {
            await fs.access(videoDir);
        } catch {
            await fs.mkdir(videoDir, { recursive: true });
        }

        return videoDir;
    }

    private async ensureArticleCacheDir(cvid: string): Promise<string> {
        if (!this.cacheConfig.enabled) return '';

        await this.ensureCacheDir();
        const articleDir = this.getArticleCacheDir(cvid);

        try {
            await fs.access(articleDir);
        } catch {
            await fs.mkdir(articleDir, { recursive: true });
        }

        return articleDir;
    }

    private getCidCacheDir(cid: string): string {
        return path.join(this.cacheConfig.directory, 'cid', cid);
    }

    private async ensureCidCacheDir(cid: string): Promise<string> {
        if (!this.cacheConfig.enabled) return '';

        await this.ensureCacheDir();
        const cidDir = this.getCidCacheDir(cid);

        try {
            await fs.access(cidDir);
        } catch {
            await fs.mkdir(cidDir, { recursive: true });
        }

        return cidDir;
    }

    private async linkCidToVideo(cid: string, bvid: string): Promise<void> {
        if (!this.cacheConfig.enabled) return;

        try {
            const cidDir = this.getCidCacheDir(cid);
            const videoDir = await this.ensureVideoCacheDir(bvid);
            const linkPath = path.join(videoDir, `cid_${cid}`);

            // Create a text file with the CID directory path (cross-platform alternative to symlinks)
            await this.writeCacheFile(linkPath, cidDir);

            // Also create reverse link
            const reverseLinkPath = path.join(cidDir, 'bvid');
            await this.writeCacheFile(reverseLinkPath, bvid);
        } catch (error) {
            console.error(`Failed to create CID-BVID links: ${error}`);
        }
    }

    private async findBvidForCid(cid: string): Promise<string | null> {
        if (!this.cacheConfig.enabled) return null;

        try {
            // First check if we already have a reverse link
            const cidDir = this.getCidCacheDir(cid);
            const existingBvid = await this.readCacheFile(path.join(cidDir, 'bvid'));
            if (existingBvid) {
                return existingBvid.trim();
            }

                         // Search through cached video info files to find matching CID
            const bvidCacheDir = path.join(this.cacheConfig.directory, 'bvid');
            try {
                const entries = await fs.readdir(bvidCacheDir);
                
                for (const entry of entries) {
                    if (entry.startsWith('BV')) {
                        const videoInfoPath = path.join(bvidCacheDir, entry, 'video_info.json');
                        const videoInfoContent = await this.readCacheFile(videoInfoPath);
                        if (videoInfoContent) {
                            try {
                                const videoInfo = JSON.parse(videoInfoContent);
                                if (videoInfo.data && videoInfo.data.cid === parseInt(cid)) {
                                    return videoInfo.data.bvid;
                                }
                                // Also check pages array for multi-part videos
                                if (videoInfo.data && videoInfo.data.pages) {
                                    for (const page of videoInfo.data.pages) {
                                        if (page.cid === parseInt(cid)) {
                                            return videoInfo.data.bvid;
                                        }
                                    }
                                }
                            } catch {
                                // Skip corrupted cache files
                            }
                        }
                    }
                }
            } catch {
                // bvid directory doesn't exist yet
            }
        } catch (error) {
            console.error(`Error finding BVID for CID ${cid}:`, error);
        }

        return null;
    }

    private async readCacheFile(filePath: string): Promise<string | null> {
        if (!this.cacheConfig.enabled) return null;

        try {
            const content = await fs.readFile(filePath, 'utf-8');
            return content.trim() || null;
        } catch {
            return null;
        }
    }

    private async writeCacheFile(filePath: string, content: string): Promise<void> {
        if (!this.cacheConfig.enabled) return;

        try {
            await fs.writeFile(filePath, content, 'utf-8');
        } catch (error) {
            console.error(`Failed to write cache file ${filePath}:`, error);
        }
    }

    private async cacheJsonResponse(cacheDir: string, filename: string, data: any): Promise<void> {
        if (!this.cacheConfig.enabled) return;

        const filePath = path.join(cacheDir, filename);
        await this.writeCacheFile(filePath, JSON.stringify(data, null, 2));
    }

    // ================================
    // HELPER FUNCTIONS - DATA EXTRACTION & FORMATTING
    // ================================

    private extractVideoInfoMarkdown(data: any): string {
        try {
            const videoData = data?.data;
            if (!videoData) return '';

            let markdown = '';

            // Title with link
            const title = videoData.title || 'Unknown Title';
            const bvid = videoData.bvid || '';
            const videoUrl = bvid ? `https://www.bilibili.com/video/${bvid}/` : '#';
            markdown += `# [${title}](${videoUrl})\n\n`;

            // Description
            if (videoData.desc) {
                markdown += `${videoData.desc.replace(/\n/g, '\n\n')}\n\n`;
            }

            // Stats table
            const stats = videoData.stat || {};
            markdown += '## Stats\n\n';
            markdown += '| Views | Danmaku | Comments | Favorites | Coins | Likes |\n';
            markdown += '|-------|---------|----------|-----------|-------|-------|\n';
            markdown += `| ${this.formatNumber(stats.view || 0)} | ${this.formatNumber(stats.danmaku || 0)} | ${this.formatNumber(stats.reply || 0)} | ${this.formatNumber(stats.favorite || 0)} | ${this.formatNumber(stats.coin || 0)} | ${this.formatNumber(stats.like || 0)} |\n\n`;

            // Uploader and staff information
            const owner = videoData.owner;
            const staff = videoData.staff || [];

            if (owner || staff.length > 0) {
                markdown += '## Creators\n\n';

                // Create array of unique creators (staff includes uploader if exists)
                const creators = [];

                // Add staff members
                if (staff.length > 0) {
                    staff.forEach((member: any) => {
                        creators.push({
                            mid: member.mid,
                            name: member.name,
                            face: member.face,
                            title: member.title || 'Staff'
                        });
                    });
                } else if (owner) {
                    // Add uploader if no staff list
                    creators.push({
                        mid: owner.mid,
                        name: owner.name,
                        face: owner.face,
                        title: 'Uploader'
                    });
                }

                if (creators.length > 0) {
                    // Create table with images on top row and names on bottom row
                    markdown += '|';
                    creators.forEach((creator: any) => markdown += ` ${creator.title} |`);
                    markdown += '\n|';
                    creators.forEach(() => markdown += '-------|');
                    markdown += '\n|';
                    creators.forEach((creator: any) => markdown += ` ![${creator.name}](${creator.face}) |`);
                    markdown += '\n|';
                    creators.forEach((creator: any) => {
                        const profileUrl = `https://space.bilibili.com/${creator.mid}`;
                        markdown += ` [${creator.name}](${profileUrl}) |`;
                    });
                    markdown += '\n\n';
                }
            }

            return markdown.trim();
        } catch (error) {
            console.error('Error extracting video info markdown:', error);
            return '';
        }
    }

    private extractCommentsMarkdown(data: any, videoData?: any): string {
        try {
            if (!data?.data?.replies || !Array.isArray(data.data.replies)) {
                return '## Comments\n\nNo comments available.\n';
            }

            const replies = data.data.replies;
            const topComments = replies.slice(0, Math.min(10, replies.length));
            
            // Get uploader and staff information for identification
            const uploaderMid = videoData?.data?.owner?.mid;
            const staffMids = new Set<number>();
            if (videoData?.data?.staff) {
                videoData.data.staff.forEach((staff: any) => staffMids.add(staff.mid));
            }

            let markdown = '## Comments\n\n';
            
            // Add summary
            const totalComments = data.data.page?.count || 0;
            const totalReplies = data.data.page?.acount || 0;
            markdown += `**Total Comments**: ${this.formatNumber(totalComments)} | **Total Replies**: ${this.formatNumber(totalReplies)}\n\n`;
            
            // Add hot comments first if available
            if (data.data.hots && Array.isArray(data.data.hots) && data.data.hots.length > 0) {
                markdown += '🔥 **Hot Comments:**\n\n';
                data.data.hots.slice(0, 3).forEach((comment: any) => {
                    markdown += this.formatSingleComment(comment, uploaderMid, staffMids);
                });
            }

            // Add regular comments
            if (topComments.length > 0) {
                if (data.data.hots && data.data.hots.length > 0) {
                    markdown += '💬 **Latest Comments:**\n\n';
                }
                topComments.forEach((comment: any) => {
                    markdown += this.formatSingleComment(comment, uploaderMid, staffMids);
                });
            }

            return markdown;
        } catch (error) {
            console.error('Error extracting comments markdown:', error);
            return '## Comments\n\nError processing comments.\n';
        }
    }

    private formatSingleComment(comment: any, uploaderMid?: number, staffMids?: Set<number>): string {
        const member = comment.member || {};
        const content = comment.content || {};
        const message = content.message || '';
        const username = member.uname || 'Unknown User';
        
        // Clean up the message - remove excessive whitespace and newlines
        const cleanMessage = message.replace(/\n+/g, '\n').replace(/\s+/g, ' ').trim();
        
        // Determine if this is from uploader or staff
        let authorRole = '';
        if (uploaderMid && member.mid === uploaderMid) {
            authorRole = ' **[UPLOADER]**';
        } else if (staffMids && staffMids.has(member.mid)) {
            authorRole = ' **[STAFF]**';
        }

        // Format stats
        const likes = this.formatNumber(comment.like || 0);
        const replies = this.formatNumber(comment.rcount || 0);
        const timeStr = comment.ctime ? new Date(comment.ctime * 1000).toLocaleDateString() : '';

        // Format the comment entry
        let commentMarkdown = `**${username}${authorRole}**: ${cleanMessage}\n\n`;
        commentMarkdown += `👍 ${likes} | 💬 ${replies}`;
        if (timeStr) {
            commentMarkdown += ` | 📅 ${timeStr}`;
        }
        commentMarkdown += '\n\n';

        // Add top replies if any (limit to 2 most liked)
        if (comment.replies && Array.isArray(comment.replies) && comment.replies.length > 0) {
            const topReplies = comment.replies
                .sort((a: any, b: any) => (b.like || 0) - (a.like || 0))
                .slice(0, 2);
            
            topReplies.forEach((reply: any) => {
                const replyMember = reply.member || {};
                const replyContent = reply.content || {};
                const replyMessage = (replyContent.message || '').replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
                const replyUsername = replyMember.uname || 'Unknown User';
                const replyLikes = this.formatNumber(reply.like || 0);
                
                let replyRole = '';
                if (uploaderMid && replyMember.mid === uploaderMid) {
                    replyRole = ' **[UPLOADER]**';
                } else if (staffMids && staffMids.has(replyMember.mid)) {
                    replyRole = ' **[STAFF]**';
                }
                
                commentMarkdown += `↳ **${replyUsername}${replyRole}**: ${replyMessage} (👍 ${replyLikes})\n\n`;
            });
        }

        commentMarkdown += '---\n\n';
        return commentMarkdown;
    }

    private extractDanmakuMarkdown(xmlContent: string, sampleInterval: number = 5): string {
        try {
            if (!xmlContent || !xmlContent.includes('<d p=')) {
                return '## Danmaku\n\nNo danmaku available.\n';
            }

            // Parse danmaku entries from XML
            const danmakuRegex = /<d p="([^"]+)">([^<]+)<\/d>/g;
            const danmakuList: Array<{time: number, content: string, type: number}> = [];
            
            let match;
            while ((match = danmakuRegex.exec(xmlContent)) !== null) {
                const params = match[1].split(',');
                const time = parseFloat(params[0]) || 0;
                const type = parseInt(params[1]) || 1;
                const content = match[2].trim();
                
                // Filter out empty or very short danmaku, and special types
                if (content.length >= 2 && type <= 3) { // Only regular danmaku types (1,2,3)
                    danmakuList.push({ time, content, type });
                }
            }

            if (danmakuList.length === 0) {
                return '## Danmaku\n\nNo valid danmaku found.\n';
            }

            // Sort by time
            danmakuList.sort((a, b) => a.time - b.time);

            // Sample danmaku - keep one every `sampleInterval` seconds
            const sampledDanmaku: Array<{time: number, content: string}> = [];
            let lastSampleTime = -sampleInterval;
            
            for (const danmaku of danmakuList) {
                if (danmaku.time - lastSampleTime >= sampleInterval) {
                    // Avoid repetitive or spam-like content
                    const isDuplicate = sampledDanmaku.some(existing => 
                        existing.content === danmaku.content || 
                        (existing.content.length > 3 && danmaku.content.includes(existing.content))
                    );
                    
                    if (!isDuplicate) {
                        sampledDanmaku.push({
                            time: danmaku.time,
                            content: danmaku.content
                        });
                        lastSampleTime = danmaku.time;
                    }
                }
            }

            // Generate markdown
            let markdown = '## Danmaku\n\n';
            markdown += `**Total Danmaku**: ${this.formatNumber(danmakuList.length)} | **Sampled**: ${sampledDanmaku.length} (every ${sampleInterval}s)\n\n`;
            
            if (sampledDanmaku.length === 0) {
                markdown += 'No meaningful danmaku samples found.\n';
                return markdown;
            }

            sampledDanmaku.forEach(danmaku => {
                const timeStr = this.formatDanmakuTime(danmaku.time);
                markdown += `**${timeStr}**: ${danmaku.content}\n\n`;
            });

            return markdown;
        } catch (error) {
            console.error('Error extracting danmaku markdown:', error);
            return '## Danmaku\n\nError processing danmaku.\n';
        }
    }

    private extractVideoSearchResults(data: any, limit: number): any {
        if (data.code !== 0) {
            return {
                error: `Search failed: ${data.message}`
            };
        }

        // Type search API returns results directly in data.result array
        if (!data.data?.result || !Array.isArray(data.data.result)) {
            return [];
        }

        const allVideos = data.data.result.filter((video: any) => video.type === 'video');
        return allVideos
            .slice(0, Math.min(limit, 20))
            .map((video: any) => ({
                bvid: video.bvid,
                title: video.title.replace(/<em class="keyword">|<\/em>/g, ''), // Remove search highlighting
                author: video.author,
                description: video.description || '',
                stats: {
                    play: video.play,
                    like: video.like,
                    duration: video.duration,
                    pubdate: this.formatPubDate(video.pubdate)
                },
                url: `https://www.bilibili.com/video/${video.bvid}`,
                thumbnail: video.pic.startsWith('//') ? 'https:' + video.pic : video.pic
            }));
    }

    private extractArticleSearchResults(data: any, limit: number): any {
        if (data.code !== 0) {
            return {
                error: `Search failed: ${data.message}`
            };
        }

        // Type search API returns results directly in data.result array
        if (!data.data?.result || !Array.isArray(data.data.result)) {
            return [];
        }

        const allArticles = data.data.result.filter((article: any) => article.type === 'article');
        return allArticles
            .slice(0, Math.min(limit, 20))
            .map((article: any) => ({
                cvid: `cv${article.id}`,
                title: article.title.replace(/<em class="keyword">|<\/em>/g, ''), // Remove search highlighting
                author: article.uname,
                summary: article.summary || '',
                stats: {
                    view: article.view,
                    like: article.like,
                    reply: article.reply,
                    pubdate: this.formatPubDate(article.pubdate)
                },
                url: `https://www.bilibili.com/read/cv${article.id}`,
                category: article.category_name || '',
                thumbnail: article.image_urls && article.image_urls.length > 0 
                    ? (article.image_urls[0].startsWith('//') ? 'https:' + article.image_urls[0] : article.image_urls[0])
                    : ''
            }));
    }

    private extractAISummaryText(data: any): string {
        try {
            const modelResult = data?.data?.model_result;
            if (!modelResult) return '';

            let markdown = '';

            // Add the main summary
            if (modelResult.summary) {
                markdown += '## Summary\n\n';
                markdown += modelResult.summary + '\n\n';
            }

            // Add the outline if available
            if (modelResult.outline && Array.isArray(modelResult.outline)) {
                markdown += '## Outline\n\n';

                modelResult.outline.forEach((section: any, index: number) => {
                    // Main section title
                    if (section.title) {
                        markdown += `${index + 1}. **${section.title}**\n`;
                    }

                    // Sub-outline items
                    if (section.part_outline && Array.isArray(section.part_outline)) {
                        section.part_outline.forEach((item: any, subIndex: number) => {
                            if (item.content) {
                                const timestamp = item.timestamp ? ` (${this.formatTime(item.timestamp)})` : '';
                                markdown += `   ${subIndex + 1}. ${item.content}${timestamp}\n`;
                            }
                        });
                    }

                    markdown += '\n';
                });
            }

            return markdown.trim();
        } catch (error) {
            console.error('Error extracting AI summary text:', error);
            return '';
        }
    }

    private extractSubtitleFromAISummary(data: any): string {
        try {
            const modelResult = data?.data?.model_result;
            if (!modelResult?.subtitle?.[0]?.part_subtitle) return '';

            const subtitles = modelResult.subtitle[0].part_subtitle;
            return subtitles.map((item: any) => {
                if (item.start_timestamp !== undefined && item.end_timestamp !== undefined && item.content) {
                    const startTime = this.formatTime(item.start_timestamp);
                    const endTime = this.formatTime(item.end_timestamp);
                    return `${startTime} --> ${endTime}\n${item.content}`;
                }
                return '';
            }).filter((item: string) => item !== '').join('\n\n');
        } catch (error) {
            console.error('Error extracting subtitle from AI summary:', error);
            return '';
        }
    }

    // ================================
    // HELPER FUNCTIONS - UTILITIES & FORMATTING
    // ================================

    private formatNumber(num: number): string {
        if (num >= 1000000) {
            return (num / 1000000).toFixed(1) + 'M';
        } else if (num >= 1000) {
            return (num / 1000).toFixed(1) + 'K';
        }
        return num.toString();
    }

    private formatTime(seconds: number): string {
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const secs = Math.floor(seconds % 60);
        const ms = Math.floor((seconds % 1) * 1000);

        return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')},${ms.toString().padStart(3, '0')}`;
    }

    private formatDanmakuTime(seconds: number): string {
        const minutes = Math.floor(seconds / 60);
        const remainingSeconds = Math.floor(seconds % 60);
        return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
    }

    private formatPubDate(timestamp: number): string {
        const date = new Date(timestamp * 1000);
        return date.toLocaleDateString('zh-CN') + ' ' + date.toLocaleTimeString('zh-CN', { hour12: false });
    }

    private async downloadSubtitleContent(url: string): Promise<string> {
        try {
            // Ensure URL has proper protocol
            const fullUrl = url.startsWith('//') ? `https:${url}` : url;

            const response = await fetch(fullUrl, {
                headers: {
                    'User-Agent': this.userAgent,
                    'Referer': 'https://www.bilibili.com/'
                }
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const data = await response.json();

            if (data?.body) {
                return data.body.map((item: any) =>
                    `${this.formatTime(item.from)} --> ${this.formatTime(item.to)}\n${item.content}`
                ).join('\n\n');
            }

            return '';
        } catch (error) {
            console.error(`Failed to download subtitle content from ${url}:`, error);
            return '';
        }
    }

    private async sanitizeSubtitles(subtitleContent: string): Promise<string | null> {
        // Check if LLM sanitization is configured
        const endpoint = process.env.BILIBILI_LLM_ENDPOINT;
        const model = process.env.BILIBILI_LLM_MODEL;
        const apiKey = process.env.BILIBILI_LLM_API_KEY;

        if (!endpoint || !model || !apiKey) {
            return null; // LLM sanitization not configured
        }

        try {
            const prompt = `Please clean up the following video subtitle content by:
1. Removing the timestamps and excessive newlines
2. Removing advertisement content and sponsor messages
3. Removing unnecessary repetitions and filler words (like "um", "uh", excessive "那个", "然后", etc.)
4. Fixing obvious transcription errors
5. Keeping all meaningful content and technical information
6. Maintaining the natural flow and structure
7. Preserving important context and explanations

Return only the cleaned subtitle content without any additional formatting or commentary.

Subtitle content to clean:
${subtitleContent}`;

            const response = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify({
                    model: model,
                    messages: [
                        {
                            role: 'user',
                            content: prompt
                        }
                    ],
                    temperature: 0.3,
                    max_tokens: Math.min(8000, Math.floor(subtitleContent.length * 0.8)) // Limit output but allow for reasonable compression
                })
            });

            if (!response.ok) {
                console.error(`LLM API request failed: ${response.status}`);
                return null;
            }

            const result = await response.json();
            const sanitizedContent = result.choices?.[0]?.message?.content;

            if (sanitizedContent && sanitizedContent.trim()) {
                return sanitizedContent.trim();
            }

            return null;
        } catch (error) {
            console.error('Error sanitizing subtitles with LLM:', error);
            return null;
        }
    }

    private async getArticleContent(cvid: string): Promise<string> {
        // Check cache first if prioritizing cache
        if (this.cacheConfig.prioritizeCache) {
            const cacheDir = this.getArticleCacheDir(cvid);
            const cachedContent = await this.readCacheFile(path.join(cacheDir, 'content.md'));
            if (cachedContent) {
                return cachedContent;
            }
        }

        const jinaReaderUrl = process.env.JINA_READER_URL || 'https://r.jina.ai/';
        const articleUrl = `https://www.bilibili.com/read/${cvid}`;
        const jinaUrl = `${jinaReaderUrl}${articleUrl}`;

        try {
            const response = await fetch(jinaUrl, {
                headers: {
                    'User-Agent': this.userAgent,
                }
            });

            if (!response.ok) {
                throw new Error(`JinaAI reader failed: ${response.status} ${response.statusText}`);
            }

            const content = await response.text();

            // Cache the content
            const cacheDir = await this.ensureArticleCacheDir(cvid);
            await this.writeCacheFile(path.join(cacheDir, 'content.md'), content);

            return content;
        } catch (error) {
            throw new Error(`Failed to retrieve article content: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    // ================================
    // AUTHENTICATION & WBI SIGNATURES
    // ================================

    private buildCookieString(): string {
        const cookieParts = [];

        // Core authentication cookies
        if (process.env.BILIBILI_SESSDATA) {
            cookieParts.push(`SESSDATA=${process.env.BILIBILI_SESSDATA}`);
        }
        if (process.env.BILIBILI_BILI_JCT) {
            cookieParts.push(`bili_jct=${process.env.BILIBILI_BILI_JCT}`);
        }
        if (process.env.BILIBILI_DEDEUSERID) {
            cookieParts.push(`DedeUserID=${process.env.BILIBILI_DEDEUSERID}`);
        }
        if (process.env.BILIBILI_DEDEUSERLID_CKMD5) {
            cookieParts.push(`DedeUserID__ckMd5=${process.env.BILIBILI_DEDEUSERLID_CKMD5}`);
        }

        // Browser identification cookies
        if (process.env.BILIBILI_BUVID3) {
            cookieParts.push(`buvid3=${process.env.BILIBILI_BUVID3}`);
        }
        if (process.env.BILIBILI_BUVID4) {
            cookieParts.push(`buvid4=${process.env.BILIBILI_BUVID4}`);
        }
        if (process.env.BILIBILI_BUVID_FP) {
            cookieParts.push(`buvid_fp=${process.env.BILIBILI_BUVID_FP}`);
        }

        // Session and tracking cookies
        if (process.env.BILIBILI_B_NUT) {
            cookieParts.push(`b_nut=${process.env.BILIBILI_B_NUT}`);
        }
        if (process.env.BILIBILI_UUID) {
            cookieParts.push(`_uuid=${process.env.BILIBILI_UUID}`);
        }
        if (process.env.BILIBILI_SID) {
            cookieParts.push(`sid=${process.env.BILIBILI_SID}`);
        }
        if (process.env.BILIBILI_B_LSID) {
            cookieParts.push(`b_lsid=${process.env.BILIBILI_B_LSID}`);
        }

        // Feature and preference cookies
        if (process.env.BILIBILI_BILI_TICKET) {
            cookieParts.push(`bili_ticket=${process.env.BILIBILI_BILI_TICKET}`);
        }
        if (process.env.BILIBILI_CURRENT_FNVAL) {
            cookieParts.push(`CURRENT_FNVAL=${process.env.BILIBILI_CURRENT_FNVAL}`);
        }

        return cookieParts.join('; ');
    }

    private getHeaders(): Record<string, string> {
        return {
            'User-Agent': this.userAgent,
            'Referer': 'https://www.bilibili.com/',
            'Cookie': this.cookies
        };
    }

    private getMixinKey(orig: string): string {
        return MIXIN_KEY_ENC_TAB
            .map((n) => orig[n])
            .join("")
            .slice(0, 32);
    }

    private async getWbiKeys(): Promise<WbiKeys> {
        // Check cache (keys are valid for about 24 hours)
        if (cachedWbiKeys && Date.now() - cachedWbiKeys.timestamp < 23 * 60 * 60 * 1000) {
            return cachedWbiKeys.keys;
        }

        const response = await fetch('https://api.bilibili.com/x/web-interface/nav', {
            headers: {
                'Cookie': this.cookies,
                'User-Agent': this.userAgent,
                'Referer': 'https://www.bilibili.com/'
            }
        });

        const data = await response.json();

        if (data.code !== 0) {
            throw new Error(`Failed to get WBI keys: ${data.message}`);
        }

        const { img_url, sub_url } = data.data.wbi_img;
        const img_key = img_url.slice(img_url.lastIndexOf('/') + 1, img_url.lastIndexOf('.'));
        const sub_key = sub_url.slice(sub_url.lastIndexOf('/') + 1, sub_url.lastIndexOf('.'));

        const keys = { img_key, sub_key };
        cachedWbiKeys = { keys, timestamp: Date.now() };

        return keys;
    }

    private encWbi(params: Record<string, string | number>, img_key: string, sub_key: string): string {
        const mixin_key = this.getMixinKey(img_key + sub_key);
        const curr_time = Math.round(Date.now() / 1000);
        const chr_filter = /[!'()*]/g;

        // Add wts parameter
        const allParams = { ...params, wts: curr_time };

        // Sort parameters and URL encode
        const query = Object.keys(allParams)
            .sort()
            .map((key) => {
                const value = (allParams as Record<string, string | number>)[key].toString().replace(chr_filter, "");
                return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
            })
            .join("&");

        // Calculate w_rid
        const wbi_sign = crypto.createHash('md5').update(query + mixin_key).digest('hex');

        return query + "&w_rid=" + wbi_sign;
    }

    async signParams(params: Record<string, string | number>): Promise<string> {
        const { img_key, sub_key } = await this.getWbiKeys();
        return this.encWbi(params, img_key, sub_key);
    }

    async request(url: string, params: Record<string, string | number> = {}, needsWbi = false): Promise<any> {
        let finalUrl = url;

        if (needsWbi && Object.keys(params).length > 0) {
            const signedQuery = await this.signParams(params);
            finalUrl = `${url}?${signedQuery}`;
        } else if (Object.keys(params).length > 0) {
            const query = new URLSearchParams();
            Object.entries(params).forEach(([key, value]) => {
                query.append(key, value.toString());
            });
            finalUrl = `${url}?${query.toString()}`;
        }

        const response = await fetch(finalUrl, {
            headers: {
                'Cookie': this.cookies,
                'User-Agent': this.userAgent,
                'Referer': 'https://www.bilibili.com/'
            }
        });

        return await response.json();
    }

    // Helper method to convert BV to AV
    private bv2av(bvid: string): number {
        const XOR_CODE = 23442827791579n;
        const MASK_CODE = 2251799813685247n;
        const BASE = 58n;

        const data = Array.from(bvid.slice(3)).reverse();
        const charCodeDic: { [key: string]: number } = {};
        'fZodR9XQDSUm21yCkr6zBqiveYah8bt4xsWpHnJE7jL5VG3guMTKNPAwcF'.split('').forEach((char, index) => {
            charCodeDic[char] = index;
        });

        let tmp = data.reduce((acc, char) => acc * BASE + BigInt(charCodeDic[char]), 0n);
        return Number((tmp & MASK_CODE) ^ XOR_CODE);
    }
}

const api = new BilibiliAPI();

const server = new Server(
    {
        name: "bilibili-analyzer",
        version: "1.0.0",
    },
    {
        capabilities: {
            tools: {},
        },
    }
);

const tools = [
    {
        name: "get_video_info",
        description: "Get comprehensive information about a Bilibili video using its BV or AV ID",
        inputSchema: {
            type: "object",
            properties: {
                identifier: {
                    type: "string",
                    description: "Video identifier (BV ID like 'BV1xV4y1A7NC' or AV ID like 'av123456' or just the number)",
                },
                raw: {
                    type: "boolean",
                    description: "If true, return raw JSON from Bilibili API. If false (default), return processed markdown format",
                    default: false,
                },
            },
            required: ["identifier"],
        },
    },
    {
        name: "get_video_subtitles",
        description: "Get available subtitles for a Bilibili video, including AI-generated subtitles",
        inputSchema: {
            type: "object",
            properties: {
                identifier: {
                    type: "string",
                    description: "Video identifier (BV ID like 'BV1xV4y1A7NC' or AV ID like 'av123456')",
                },
                cid: {
                    type: "string",
                    description: "Optional: specific video part CID. If not provided, will use the first part",
                },
                raw: {
                    type: "boolean",
                    description: "If true, return raw JSON from Bilibili API. If false (default), return processed subtitle text",
                    default: false,
                },
            },
            required: ["identifier"],
        },
    },
    {
        name: "get_ai_summary",
        description: "Get AI-generated summary and outline for a Bilibili video",
        inputSchema: {
            type: "object",
            properties: {
                identifier: {
                    type: "string",
                    description: "Video identifier (BV ID like 'BV1xV4y1A7NC' or AV ID like 'av123456')",
                },
                cid: {
                    type: "string",
                    description: "Optional: specific video part CID",
                },
                up_mid: {
                    type: "string",
                    description: "Optional: uploader's user ID (mid)",
                },
            },
            required: ["identifier"],
        },
    },
    {
        name: "search_videos",
        description: "Search for videos on Bilibili using keywords",
        inputSchema: {
            type: "object",
            properties: {
                keyword: {
                    type: "string",
                    description: "Search keyword or phrase",
                },
                page: {
                    type: "number",
                    description: "Page number (default: 1)",
                    default: 1,
                },
                limit: {
                    type: "number",
                    description: "Number of video results to return (default: 5, max: 20)",
                    default: 5,
                },
                raw: {
                    type: "boolean",
                    description: "If true, return raw JSON from Bilibili API. If false (default), return processed video list",
                    default: false,
                },
            },
            required: ["keyword"],
        },
    },
    {
        name: "get_user_info",
        description: "Get detailed information about a Bilibili user",
        inputSchema: {
            type: "object",
            properties: {
                mid: {
                    type: "string",
                    description: "User's Bilibili ID (mid)",
                },
            },
            required: ["mid"],
        },
    },
    {
        name: "get_video_comments",
        description: "Get comments from a Bilibili video",
        inputSchema: {
            type: "object",
            properties: {
                identifier: {
                    type: "string",
                    description: "Video identifier (BV ID like 'BV1xV4y1A7NC' or AV ID like 'av123456')",
                },
                page: {
                    type: "number",
                    description: "Page number (default: 1)",
                    default: 1,
                },
                page_size: {
                    type: "number",
                    description: "Number of comments per page (default: 20, max: 20)",
                    default: 20,
                },
                sort: {
                    type: "number",
                    description: "Sort order: 0=by time, 1=by likes, 2=by replies (default: 0)",
                    default: 0,
                },
                raw: {
                    type: "boolean",
                    description: "If true, return raw JSON from Bilibili API. If false (default), return processed markdown format",
                    default: false,
                },
            },
            required: ["identifier"],
        },
    },
    {
        name: "get_video_danmaku",
        description: "Get danmaku (bullet comments) from a Bilibili video. Accepts either CID for specific parts or BVID/AV for the first part",
        inputSchema: {
            type: "object",
            properties: {
                identifier: {
                    type: "string",
                    description: "Either a CID (numeric, for specific video part) or BVID/AV ID (defaults to first part). Examples: '25814637648' (CID) or 'BV1eHKNzNE3o' (BVID)",
                },
                raw: {
                    type: "boolean",
                    description: "If true, return raw XML from Bilibili API. If false (default), return processed markdown format",
                    default: false,
                },
            },
            required: ["identifier"],
        },
    },
    {
        name: "get_article",
        description: "Get content of a Bilibili article using JinaAI reader, or raw metadata with raw=true",
        inputSchema: {
            type: "object",
            properties: {
                cvid: {
                    type: "string",
                    description: "Article CV ID (like 'cv42058664' or just the number)",
                },
                raw: {
                    type: "boolean",
                    description: "If true, return raw JSON from Bilibili API (basic article metadata). If false (default), return full article content via JinaAI reader",
                    default: false,
                },
            },
            required: ["cvid"],
        },
    },
    {
        name: "get_current_user_info",
        description: "Get information about the currently logged-in user",
        inputSchema: {
            type: "object",
            properties: {},
            required: [],
        },
    },
    {
        name: "get_content_transcription",
        description: "Get LLM-cleaned transcription of video content (removes ads, filler words, transcription errors while preserving meaningful content). Automatically ensures subtitles are available first.",
        inputSchema: {
            type: "object",
            properties: {
                identifier: {
                    type: "string",
                    description: "Video identifier (BV ID like 'BV1xV4y1A7NC' or AV ID like 'av123456')",
                },
            },
            required: ["identifier"],
        },
    },
    {
        name: "get_video_cids",
        description: "Get all CIDs (Content IDs) for a video, useful for multi-part videos, series, or collections where each part has its own CID for danmaku and subtitles",
        inputSchema: {
            type: "object",
            properties: {
                identifier: {
                    type: "string",
                    description: "Video identifier (BV ID like 'BV1xV4y1A7NC' or AV ID like 'av123456')",
                },
            },
            required: ["identifier"],
        },
    },
    {
        name: "search_articles",
        description: "Search for articles on Bilibili using keywords",
        inputSchema: {
            type: "object",
            properties: {
                keyword: {
                    type: "string",
                    description: "Search keyword or phrase",
                },
                page: {
                    type: "number",
                    description: "Page number (default: 1)",
                    default: 1,
                },
                limit: {
                    type: "number",
                    description: "Number of article results to return (default: 5, max: 20)",
                    default: 5,
                },
                raw: {
                    type: "boolean",
                    description: "If true, return raw JSON from Bilibili API. If false (default), return processed article list",
                    default: false,
                },
            },
            required: ["keyword"],
        },
    },
];

server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    if (!args) {
        throw new Error("Missing arguments");
    }

    try {
        switch (name) {
            case "get_video_info": {
                const isRaw = args.raw as boolean || false;
                const result = await api.getVideoInfo(args.identifier as string, isRaw);
                return {
                    content: [
                        {
                            type: "text",
                            text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "get_video_subtitles": {
                const isRaw = args.raw as boolean || false;
                const result = await api.getVideoSubtitles(args.identifier as string, args.cid as string, isRaw);
                return {
                    content: [
                        {
                            type: "text",
                            text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "get_ai_summary": {
                const result = await api.getAISummary(args.identifier as string, args.cid as string, args.up_mid as string);
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "search_videos": {
                const isRaw = args.raw as boolean || false;
                const result = await api.searchVideos(
                    args.keyword as string,
                    (args.page as number) || 1,
                    (args.limit as number) || 5,
                    isRaw
                );
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "search_articles": {
                const isRaw = args.raw as boolean || false;
                const result = await api.searchArticles(
                    args.keyword as string,
                    (args.page as number) || 1,
                    (args.limit as number) || 5,
                    isRaw
                );
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "get_user_info": {
                const result = await api.getUserInfo(args.mid as string);
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "get_video_comments": {
                const isRaw = args.raw as boolean || false;
                const result = await api.getVideoComments(
                    args.identifier as string,
                    (args.page as number) || 1,
                    (args.page_size as number) || 20,
                    (args.sort as number) || 0,
                    isRaw
                );
                return {
                    content: [
                        {
                            type: "text",
                            text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "get_video_danmaku": {
                const isRaw = args.raw as boolean || false;
                const result = await api.getVideoDanmaku(args.identifier as string, undefined, isRaw);
                return {
                    content: [
                        {
                            type: "text",
                            text: result,
                        },
                    ],
                };
            }

            case "get_article": {
                const isRaw = args.raw as boolean || false;
                const result = await api.getArticle(args.cvid as string, isRaw);
                return {
                    content: [
                        {
                            type: "text",
                            text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "get_current_user_info": {
                const result = await api.getCurrentUserInfo();
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "get_content_transcription": {
                const result = await api.getContentTranscription(args.identifier as string);
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            case "get_video_cids": {
                const result = await api.getVideoCids(args.identifier as string);
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }

            default:
                throw new Error(`Unknown tool: ${name}`);
        }
    } catch (error) {
        return {
            content: [
                {
                    type: "text",
                    text: `Error: ${error instanceof Error ? error.message : String(error)}`,
                },
            ],
            isError: true,
        };
    }
});

async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
}

main().catch(console.error); 