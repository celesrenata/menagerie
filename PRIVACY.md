# Menagerie Privacy Policy

**Last Updated: November 16, 2026**

Menagerie respects your privacy and is committed to transparency about how we
handle your data. Below is a simple breakdown of where key pieces of data
go—and, importantly, where they don't.

## **Where Your Data Goes (And Where It Doesn't)**

- **Code & Files**: Menagerie accesses files on your local machine when needed
  for AI-assisted features. When you send commands to Menagerie, relevant files
  may be transmitted to your chosen AI model provider (e.g., OpenAI, Anthropic,
  OpenRouter, or a local endpoint) to generate responses. If you use the Zoo
  Gateway provider (a hosted upstream inherited from Menagerie's predecessor),
  your code may transit that upstream's servers only to forward it to the
  underlying model. Otherwise, your code is sent directly to the provider. AI
  providers may store data per their privacy policies.
- **Commands**: Any commands executed through Menagerie happen on your local
  environment. However, when you use AI-powered features, the relevant code and
  context from your commands may be transmitted to your chosen AI model
  provider (e.g., OpenAI, Anthropic, OpenRouter, or a local endpoint) to
  generate responses. We do not have access to or store this data, but AI
  providers may process it per their privacy policies.
- **Prompts & AI Requests**: When you use AI-powered features, your prompts and
  relevant project context are sent to your chosen AI model provider (e.g.,
  OpenAI, Anthropic, OpenRouter, or a local endpoint) to generate responses. We
  do not store or process this data. These AI providers have their own privacy
  policies and may store data per their terms of service. If you use the Zoo
  Gateway provider, prompts may transit that upstream's servers only to forward
  them to the underlying model.
- **API Keys & Credentials**: If you enter an API key (e.g., to connect an AI
  model), it is stored locally on your device in VS Code's secret storage and
  never sent to us or any third party, except the provider you have chosen. The
  same applies to the OmniRoute Skill Hub key.
- **Telemetry (Usage Data)**: Menagerie sends no analytics. No telemetry client
  is registered by the extension, no usage or error data is transmitted, and
  there is no telemetry opt-in/opt-out prompt. There is nothing to disable:
  this build contains no analytics code path that can transmit your data.
- **Marketplace**: The custom mode and MCP profile listings shown in the
  Marketplace view are bundled with the extension and loaded from local files;
  browsing them makes no network requests. Installing a profile only writes
  into your own editor configuration.

## **How We Use Your Data (If Collected)**

- We do **not** sell or share your data.
- We do **not** train any models on your data.

## **Your Choices & Control**

- You can run models locally to prevent data being sent to third-parties.
- You can delete Menagerie to stop all data collection.

## **Security & Updates**

We take reasonable measures to secure your data, but no system is 100% secure.
If this privacy policy changes, it will be updated in the repository.

## **Contact Us**

For any privacy-related questions, open an issue on
[GitHub](https://github.com/celesrenata/menagerie/issues).

---

By using Menagerie, you agree to this Privacy Policy.
