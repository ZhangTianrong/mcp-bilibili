# MCP Tools

This is a modular toolkit for creating MCP (Model Context Protocol) tools. Each tool is a standalone executable that can be used independently.

https://github.com/modelcontextprotocol/typescript-sdk

## Prerequisites

- Node.js 23+ (or Bun/Deno/Anything that supports running .ts files)
- Bun (for building executables)

## Installing Bun

If you don't have Bun installed, you can install it using one of the following methods:

### macOS and Linux

```bash
# Using curl (recommended)
curl -fsSL https://bun.sh/install | bash

# Using Homebrew
brew install oven-sh/bun/bun

# Using npm
npm install -g bun
```

### Windows

```bash
# Using PowerShell
powershell -c "irm bun.sh/install.ps1|iex"

# Using npm
npm install -g bun

# Using Scoop
scoop install bun
```

Verify your installation by running:

```bash
bun --version
```

## Installation

```bash
pnpm install
```

## Project Structure

This project demonstrates a modular approach to building MCP tools:

- Each tool is defined in its own TypeScript file in the `src` directory
- Each tool can be built into a standalone executable in the `bin` directory
- The main `index.ts` provides a simple "Hello World" example

### Available Tools

1. **Bilibili** (`src/bilibili.ts`): Comprehensive Bilibili video analysis tool with support for video analysis, AI summaries, subtitles, search, user profiles, comments, danmaku, and articles

## Bilibili Analysis Tool

The Bilibili tool provides comprehensive analysis capabilities for Bilibili videos, including:

- Video information (uploader, view counts, stats, etc.)
- AI-generated subtitles and user-submitted subtitles
- AI-generated video summaries and outlines
- Video search functionality
- User profile information
- Comments retrieval
- Danmaku (bullet comments) extraction

### Bilibili Tool Setup

#### Required Environment Variables

The Bilibili tool requires authentication through cookies. Set these environment variables with your Bilibili session data:

```bash
# Core authentication cookies (Required)
export BILIBILI_SESSDATA="your_sessdata_here"
export BILIBILI_BILI_JCT="your_bili_jct_here"
export BILIBILI_DEDEUSERID="your_dedeuserid_here"
export BILIBILI_DEDEUSERLID_CKMD5="your_dedeuserlid_ckmd5_here"

# Browser identification cookies (Recommended for better functionality)
export BILIBILI_BUVID3="your_buvid3_here"
export BILIBILI_BUVID4="your_buvid4_here"
export BILIBILI_BUVID_FP="your_buvid_fp_here"

# Session and tracking cookies (Optional but may improve reliability)
export BILIBILI_B_NUT="your_b_nut_here"
export BILIBILI_UUID="your_uuid_here"
export BILIBILI_SID="your_sid_here"
export BILIBILI_B_LSID="your_b_lsid_here"

# LLM Subtitle Sanitization (Optional - enables subtitle cleanup)
export BILIBILI_LLM_ENDPOINT="https://api.openai.com/v1/chat/completions"
export BILIBILI_LLM_MODEL="gpt-4o-mini"
export BILIBILI_LLM_API_KEY="your_openai_api_key_here"
```

#### How to Get Bilibili Cookies

1. Log into your Bilibili account at https://www.bilibili.com
2. Open browser developer tools (F12)
3. Go to the Application/Storage tab → Cookies → https://www.bilibili.com
4. Copy the values for the required cookies:
   - `SESSDATA` (required)
   - `buvid3` (optional)
   - `bili_jct` (optional)
   - `DedeUserID` (optional)
   - `DedeUserID__ckMd5` (optional)

#### Available Functions

1. **get_video_info**: Get comprehensive video information
   ```bash
   # Usage: Provide BV ID (like BV1xV4y1A7NC) or AV ID (like av123456)
   ```

2. **get_video_subtitles**: Get available subtitles including AI-generated ones
   ```bash
   # Returns list of available subtitles with download URLs
   # Caches subtitles.txt with full subtitle content
   ```

3. **get_subtitle_content**: Download and parse actual subtitle content
   ```bash
   # Parse subtitle JSON format with timestamps and text
   ```

4. **get_ai_summary**: Get AI-generated video summary and outline
   ```bash
   # Returns structured summary with timestamps and key points
   # Also extracts and caches subtitles.txt if available in the response
   ```

5. **search_videos**: Search Bilibili for videos
   ```bash
   # Comprehensive search with pagination support
   ```

6. **get_user_info**: Get detailed user profile information
   ```bash
   # User stats, bio, level, and other profile data
   ```

7. **get_video_comments**: Get video comments with pagination
   ```bash
   # Support for different sorting: by time, likes, or replies
   ```

8. **get_video_danmaku**: Get danmaku (bullet comments) in XML format
   ```bash
   # Raw danmaku data with timestamps and styling info
   ```

9. **get_article**: Get Bilibili article content using JinaAI reader (or raw metadata with raw=true)
   ```bash
   # By default: Returns full article content in markdown format via JinaAI reader
   # With raw=true: Returns basic article metadata from Bilibili API
   # Supports env variable JINA_READER_URL to use custom JinaAI instance
   ```

10. **get_current_user_info**: Get currently logged-in user information
    ```bash
    # Current user profile, stats, and login status
    ```

11. **get_content_transcription**: Get LLM-cleaned transcription of video content
    ```bash
    # Automatically ensures subtitles are available, then uses LLM to remove ads, 
    # filler words, and transcription errors while preserving meaningful content
    # Requires LLM environment variables to be configured
    ```

### Bilibili Usage Examples

```bash
# Get current user info
echo '{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "get_current_user_info", "arguments": {}}}' | ./bin/mcp-bilibili

# Get video information
echo '{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "get_video_info", "arguments": {"identifier": "BV1gqMczxEtc"}}}' | ./bin/mcp-bilibili

# Get article content using JinaAI reader (default behavior)
echo '{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "get_article", "arguments": {"cvid": "cv42058664"}}}' | ./bin/mcp-bilibili

# Get raw article metadata from Bilibili API
echo '{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "get_article", "arguments": {"cvid": "cv42058664", "raw": true}}}' | ./bin/mcp-bilibili

# Get AI summary
echo '{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "get_ai_summary", "arguments": {"identifier": "BV1gqMczxEtc"}}}' | ./bin/mcp-bilibili

# Search for videos
echo '{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "search_videos", "arguments": {"keyword": "明日方舟", "page": 1}}}' | ./bin/mcp-bilibili

# Get content transcription (cleaned subtitles)
echo '{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "get_content_transcription", "arguments": {"identifier": "BV1gqMczxEtc"}}}' | ./bin/mcp-bilibili
```

### Content Transcription with LLM

When the LLM environment variables are configured, you can use the `get_content_transcription` tool to get cleaned video transcriptions:

- **subtitles.txt**: Original full subtitle content (cached by `get_video_subtitles` or `get_ai_summary`)
- **transcription.txt**: LLM-cleaned version with removed ads, filler words, and transcription errors

The `get_content_transcription` tool:
1. Automatically ensures subtitles are available (calls `get_video_subtitles` internally if needed)
2. Uses LLM to clean up the content by:
   - Removing advertisement content and sponsor messages
   - Removing unnecessary repetitions and filler words (like "um", "uh", excessive "那个", "然后", etc.)
   - Fixing obvious transcription errors
   - Keeping all meaningful content and technical information
   - Maintaining natural flow and structure
   - Preserving important context and explanations
3. Caches the result as `transcription.txt`
4. Returns an error if LLM environment variables are not configured

This is particularly useful when LLMs need to understand video content but the raw subtitles are too verbose or contain too much noise.

Compatible with any OpenAI-compatible API (OpenAI, Azure OpenAI, local models, etc.).

### Authentication & WBI Signatures

The tool automatically handles:
- WBI signature generation for API requests that require it
- Cookie-based authentication
- Rate limiting and caching of WBI keys (valid for ~24 hours)
- Proper request headers and referrers

## Creating Your Own Tool

To create a new tool:

1. Create a new TypeScript file in the `src` directory (e.g., `src/mytool.ts`)
2. Use the existing tools as templates
3. Add a build script to `package.json`:

```json
"build:mytool": "mkdir -p bin && bun build src/mytool.ts --compile --minify --sourcemap --outfile bin/mcp-mytool"
```

4. Update the `build:all` script to include your new tool

## Usage

### Building Executables

```bash
# Build the Bilibili tool
pnpm build
```

The resulting executable will be in the `bin` directory and can be run directly:

```bash
./bin/mcp-bilibili
```

## Cursor Notes

When using the tool with Cursor, always use the full path to the executable:

```
/path/to/your/project/bin/mcp-bilibili
```

Alternatively, you can run the TypeScript file directly with Node:

```
/path/to/node ~/path/to/project/src/bilibili.ts
```

## Testing

```bash
# Run all tests
pnpm test

# Run tests in watch mode
pnpm test:watch

# Run tests with coverage
pnpm test:coverage
```

## Notes

- The Bilibili tool requires valid cookies for most functionality
- Some APIs may have rate limits - the tool includes basic caching
- WBI signatures are automatically generated and cached for efficiency
- Video IDs can be provided as BV codes (BV1xV4y1A7NC) or AV codes (av123456)
- Most endpoints support both logged-in and guest access, but some features require authentication

