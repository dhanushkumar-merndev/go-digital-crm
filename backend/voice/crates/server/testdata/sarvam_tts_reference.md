> This page is for API reference.

> For clean Markdown of any page, append `.md` to the page URL.
> Before writing code against Sarvam APIs, read the instructions for AI agents (auth header, status codes, model names, Odia codes): https://docs.sarvam.ai/api/developer-tools/build-with-ai.md
> For a section index, append `/llms.txt` to any section URL (for example https://docs.sarvam.ai/api/llms.txt or https://docs.sarvam.ai/voice-agents/llms.txt).
> To search these docs from Claude Code, Cursor or another MCP client, connect to https://docs.sarvam.ai/_mcp/server.

# Convert text to speech

POST https://api.sarvam.ai/text-to-speech
Content-Type: application/json

Convert text into spoken audio. The response is JSON, and each item in `audios` is base64-encoded audio that you must decode before use. The audio is WAV unless you set `output_audio_codec`.

**Models**

| Model | Speakers | Default speaker |
|-------|----------|-----------------|
| `bulbul:v4-flash` | 200+ persona IDs such as `simran_en_customer` | `shubh_enhi_ads` |
| `bulbul:v3` (API default when `model` is omitted) | 37 names such as `shubh` | `shubh` |

Both models use the same request format and accept the same parameters, languages and limits.

**Ranges and defaults (both models)**

| Parameter | Range | Default |
|-----------|-------|---------|
| `text` | 1 to 2,500 characters | |
| `pace` | 0.5 to 2.0 | 1.0 |
| `pitch` | -0.5 to 0.5 | 0.0 |
| `loudness` | 0.1 to 2.5 | 1.0 |
| `temperature` | 0.01 to 1.0 | 0.6 |
| `speech_sample_rate` | 8000, 16000, 22050, 24000, 32000, 44100, 48000 Hz | 22050 Hz |

Speakers are not shared between models. A speaker that does not match the chosen model returns a `400` that lists the valid speakers.

Reference: https://docs.sarvam.ai/api-reference/text-to-speech/convert

## Authentication

- `api-subscription-key` header (required) — API Key authentication via header

## Request

### Body (application/json)

This endpoint expects a Sarvam_Model_API_TextToSpeechRequest.

- `text` (SarvamModelApiTextToSpeechRequestText, required) — The text to convert into speech, up to 2,500 characters. Code-mixed text (English and Indic languages) is supported. Write Indic words in their native script for the best quality.
- `language_code` (enum, required) — The language of the text, as a BCP-47 code. Both models accept all 11 codes. The language also guides the text normalization applied before synthesis.
  - Allowed values: `bn-IN`, `en-IN`, `gu-IN`, `hi-IN`, `kn-IN`, `ml-IN`, `mr-IN`, `od-IN`, `pa-IN`, `ta-IN`, `te-IN`
- `speaker` (enum, optional, nullable, default: shubh) — The voice to use. Speaker names are case-sensitive and lowercase, and must match the chosen model. * **`bulbul:v3`** (default `shubh`): shubh, aditya, ritu, priya, neha, rahul, pooja, rohan, simran, kavya, amit, dev, ishita, shreya, ratan, varun, manan, sumit, roopa, kabir, aayan, ashutosh, advait, anand, tanya, tarun, sunny, mani, gokul, vijay, shruti, suhani, mohit, kavitha, rehan, soham, rupali * **`bulbul:v4-flash`** (default `shubh_enhi_ads`): 200+ personas named `<name>_<language>_<style>`, such as `shubh_hi_devotional` or `simran_en_customer`. See the [Voices guide](https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/voices#bulbul-v4-flash-voices) for the full catalog.
  - Allowed values: `aditya`, `ritu`, `priya`, `neha`, `rahul`, `pooja`, `rohan`, `simran`, `kavya`, `amit`, `dev`, `ishita`, `shreya`, `ratan`, `varun`, `manan`, `sumit`, `roopa`, `kabir`, `aayan`, `shubh`, `ashutosh`, `advait`, `anand`, `tanya`, `tarun`, `sunny`, `mani`, `gokul`, `vijay`, `shruti`, `suhani`, `mohit`, `kavitha`, `rehan`, `soham`, `rupali`, `arnab_bn_conversation`, `roopa_bn_conversational`, `bimal_bn_suspense`, `aditi_en_stories`, `aparna_en_companion`, `aparna_en_edtech`, `ashwin_en_sports`, `ashwin_en_sports_energetic`, `chandrika_en_stories`, `dev_en_recovery`, `dev_en_conversational`, `deven_en_conversation`, `ishita_en_customer`, `ishita_en_medical`, `ishita_en_numbers`, `ishita_en_social`, `ishita_en_stories`, `kalpit_en_edtech`, `nachiket_en_ads`, `neha_en_customer`, `neha_en_latenight`, `nupur_en_kids`, `ojas_en_social`, `ritu_en_edtech`, `ritu_en_latenight`, `ritu_en_medical`, `ritu_en_reels`, `rohan_en_recovery`, `roopa_en_conversational`, `rustom_en_suspense`, `sanchita_en_companion`, `sanchita_en_insurance`, `sanchita_en_recovery`, `sanchita_en_market`, `sanchita_en_social`, `shabana_en_edtech`, `shalini_en_companion`, `shalini_en_customer`, `shubh_en_narration`, `shubh_en_numbers`, `shubh_en_ads`, `shubh_en_recovery`, `shubh_en_audiobook`, `shubh_en_narration_gentle`, `shubh_en_sports`, `simran_en_narration`, `simran_en_automobile`, `simran_en_conversation`, `simran_en_customer`, `simran_en_edtech`, `simran_en_edtech_bot`, `simran_en_sales`, `simran_en_recovery`, `simran_en_ads`, `simran_en_therapist`, `sunny_en_social`, `varun_en_ads`, `varun_en_suspense`, `zarina_en_conversation`, `amelia_en_conversational`, `sophia_en_conversational`, `girish_en_documentary`, `girish_en_devotional`, `payal_en_edtech`, `sarang_en_narration`, `ishita_enhi_companion`, `ishita_enhi_customer`, `ishita_enhi_customer_expressive`, `sanchita_enhi_companion`, `shalini_enhi_companion`, `shalini_enhi_customer`, `shubh_enhi_companion`, `shubh_enhi_ads`, `shubh_enhi_banking`, `simran_enhi_companion`, `simran_enhi_customer`, `simran_enhi_banking_expressive`, `sunny_enhi_customer`, `bhavik_gu_conversation`, `pooja_gu_conversational`, `pooja_gu_customer`, `aayan_hi_conversational`, `amit_hi_conversational`, `ashutosh_hi_conversational`, `kabir_hi_conversational`, `kavya_hi_conversational`, `manan_hi_conversational`, `rahul_hi_conversational`, `sumit_hi_conversational`, `aditya_hi_conversational`, `aditya_hi_sales`, `anand_hi_documentary`, `anand_hi_news`, `aparna_hi_customer`, `aparna_hi_kyc`, `ashok_hi_character`, `ashok_hi_news`, `chhavi_hi_kids`, `ishita_hi_ads`, `ishita_hi_edtech`, `ishita_hi_banking`, `ishita_hi_ads_informal`, `ishita_hi_devotional`, `ishita_hi_numbers`, `ishita_hi_social`, `kunal_hi_kids`, `mahesh_hi_documentary`, `mani_hi_devotional`, `mani_hi_conversational`, `mohit_hi_conversational`, `nachiket_hi_devotional`, `priya_hi_recovery`, `ratan_hi_latenight`, `ratan_hi_customer_expressive`, `ratan_hi_documentary`, `ratan_hi_devotional`, `ratan_hi_recovery`, `ratan_hi_social`, `ratan_hi_sports`, `ratan_hi_latenight_warm`, `rehan_hi_social`, `ritu_hi_customer_utility`, `ritu_hi_kids`, `ritu_hi_conversation`, `ritu_hi_customer`, `ritu_hi_edtech`, `ritu_hi_ads_formal`, `ritu_hi_banking`, `ritu_hi_ads_informal`, `ritu_hi_insurance`, `ritu_hi_edtech_bot`, `ritu_hi_medical`, `ritu_hi_sales`, `ritu_hi_reels`, `ritu_hi_social`, `ritu_hi_customer_warm`, `ritu_hi_social_lively`, `roopa_hi_companion`, `roopa_hi_narration`, `roopa_hi_recovery`, `roopa_hi_market`, `roopa_hi_conversational`, `sanchita_hi_assistant`, `sanchita_hi_edtech`, `sanchita_hi_banking`, `sanchita_hi_feedback`, `sanchita_hi_ads_formal`, `sanchita_hi_ads_informal`, `sanchita_hi_interview`, `sanchita_hi_romantic`, `sanchita_hi_market`, `sanchita_hi_social`, `sanchita_hi_kyc`, `sarika_hi_conversation`, `shalini_hi_companion`, `shalini_hi_social`, `shreya_hi_conversational`, `shreya_hi_news`, `shruti_hi_edtech`, `shubh_hi_customer`, `shubh_hi_ecomm`, `shubh_hi_stories_mixed`, `shubh_hi_devotional`, `shubh_hi_ads`, `shubh_hi_recovery`, `shubh_hi_stories_dramatic`, `simran_hi_assistant`, `simran_hi_narration`, `simran_hi_automobile`, `simran_hi_conversation`, `simran_hi_news_breaking`, `simran_hi_social_energetic`, `simran_hi_social_excited`, `simran_hi_latenight`, `simran_hi_news`, `simran_hi_recovery`, `simran_hi_sales`, `suchitra_hi_ecomm`, `suhani_hi_social`, `sunny_hi_ads`, `sunny_hi_reels`, `tarun_hi_conversational`, `tarun_hi_sales`, `chaitra_hi_customer`, `shilpa_hi_narration`, `tanya_hi_narration`, `aarti_hi_customer`, `advait_hi_character`, `aryaman_hi_ads`, `chirag_hi_social`, `girish_hi_devotional`, `mukul_hi_ads`, `mukul_hi_suspense`, `suman_hi_companion`, `vaibhav_hi_social`, `vandana_hi_ecomm`, `vipul_hi_social`, `chaitra_kn_conversation`, `chaitra_kn_narration`, `chetan_kn_conversation`, `suchitra_kn_narration`, `darshan_kn_customer`, `hamsa_kn_narration`, `manjunath_kn_ivr`, `prajwal_kn_narration`, `sahana_kn_customer`, `spoorthi_kn_customer`, `yashas_kn_sales`, `anagha_ml_companion`, `midhun_ml_companion`, `nimisha_ml_companion`, `sreejith_ml_customer`, `ishita_mr_conversational`, `mrunal_mr_narration`, `neha_mr_narration`, `nilesh_mr_conversation`, `ritu_mr_insurance`, `ritu_mr_narration`, `rupali_mr_stories`, `soham_mr_narration`, `mukul_mr_stories`, `ashis_or_customer`, `barsha_or_stories`, `debasish_or_narration`, `ipsita_or_customer`, `jyotirmayee_or_edtech`, `manas_or_customer`, `niranjan_or_companion`, `prasanta_or_documentary`, `rashmita_or_companion`, `snigdha_or_customer`, `soumya_or_stories`, `subhashree_or_customer`, `anand_pa_conversation`, `anand_pa_customer`, `harpreet_pa_narration`, `jaspal_pa_banking`, `gokul_ta_narration`, `aravind_ta_ads`, `aravind_ta_suspense`, `vijay_ta_narration`, `arun_ta_customer`, `ilango_ta_customer`, `meenakshi_ta_narration`, `nila_ta_customer`, `senthil_ta_documentary`, `thenmozhi_ta_customer`, `kavitha_te_conversation`, `kavitha_te_narration`, `pooja_te_conversation`, `tarun_te_narration`, `bindu_te_customer`, `charan_te_companion`, `chiranjeevi_te_stories`, `harika_te_stories_dramatic`, `lavanya_te_narration`, `mounika_te_narration`, `raviteja_te_narration`, `sravani_te_companion`, `srinath_te_customer`, `venkat_te_narration`
- `pitch` (double, optional, nullable) — Controls the pitch of the audio. Lower values give a deeper voice and higher values a sharper one. Range: -0.5 to 0.5. Default: 0.0. Values outside the range return a `400`.
- `pace` (double, optional, nullable, default: 1) — Speed relative to the voice's natural speed. `1.0` is the voice's default, lower is slower and higher is faster. Range: 0.5 to 2.0. The final speed is also limited to 0.5 to 2.0. Values outside the range return a `400`.
- `loudness` (double, optional, nullable) — Controls the loudness of the audio. Lower values are quieter and higher values louder. Range: 0.1 to 2.5. Default: 1.0. Values outside the range return a `400`.
- `speech_sample_rate` (enum, optional, nullable, default: 22050) — The sample rate of the output audio in Hz. Default: 22050. The REST API accepts 8000, 16000, 22050, 24000, 32000, 44100 and 48000. The streaming APIs accept only 8000, 16000, 22050 and 24000.
  - Allowed values: `8000`, `16000`, `22050`, `24000`, `32000`, `44100`, `48000`
- `enable_preprocessing` (boolean, optional, default: false) — Normalizes English words and numeric entities (such as numbers and dates) before synthesis. Accepted on both models. Default: false.
- `model` (enum, optional) — The model to use. - **`bulbul:v4-flash`**: the latest model, recommended for new integrations. Same request format as `bulbul:v3`, with 200+ persona voices. - **`bulbul:v3`**: the API default when `model` is omitted. 37 named speakers.
  - Allowed values: `bulbul:v3`, `bulbul:v4-flash`
- `output_audio_codec` (enum, optional, nullable, default: wav) — The audio format of the response. Default: `wav`. `opus` works at 8000, 16000, 24000 and 48000 Hz. At the default 22050 Hz it returns a `400`, so set `speech_sample_rate` when you use it.
  - Allowed values: `mp3`, `linear16`, `mulaw`, `alaw`, `opus`, `flac`, `aac`, `wav`
- `temperature` (double, optional, nullable, default: 0.6) — Controls how much randomness and expressiveness the model uses. Lower values give steadier, more consistent speech. Higher values sound more expressive but can introduce artifacts. Range: 0.01 to 1.0. Default: 0.6.
- `dict_id` (string, optional, nullable) — The ID of a pronunciation dictionary to apply. Matching words in the text are replaced with their custom pronunciations before synthesis. Format: `p_` followed by 8 hex characters. An unknown ID returns a `404`. Create and manage dictionaries with the [Pronunciation Dictionary API](https://docs.sarvam.ai/api-reference/pronunciation-dictionary/create). Supported on both models.
- `enable_cached_responses` (boolean, optional, default: false) — Beta. Requests caching for identical requests. Behavior is not guaranteed, and identical requests can still return newly generated audio. Default: false.

## Response

### 200

Successful Response

- `request_id` (string, required, nullable)
- `audios` (list of string, required) — The generated audio as base64-encoded strings, in the format set by `output_audio_codec` (WAV by default).

## Errors

### 400 Bad Request Error

Bad Request

- `error` (Sarvam_Model_API_ErrorDetails, required) — Error details

### 402 Payment Required Error

Quota Exceeded

- `error` (Sarvam_Model_API_ErrorDetails, required) — Error details

### 403 Forbidden Error

Forbidden

- `error` (Sarvam_Model_API_ErrorDetails, required) — Error details

### 422 Unprocessable Entity Error

Unprocessable Entity

- `error` (Sarvam_Model_API_ErrorDetails, required) — Error details

### 429 Too Many Requests Error

Quota Exceeded

- `error` (Sarvam_Model_API_ErrorDetails, required) — Error details

### 500 Internal Server Error

Internal Server Error

- `error` (Sarvam_Model_API_ErrorDetails, required) — Error details

## Types

### SarvamModelApiTextToSpeechRequestText

The text to convert into speech, up to 2,500 characters. Code-mixed text (English and Indic languages) is supported. Write Indic words in their native script for the best quality.

- string

### Sarvam_Model_API_ErrorDetails

- `request_id` (string, required, nullable)
- `message` (string, required) — Message describing the error
- `code` (enum, required) — Error code for the specific error that has occurred. Refer to the error code documentation for more details.
  - Allowed values: `invalid_request_error`, `internal_server_error`, `unprocessable_entity_error`, `insufficient_quota_error`, `invalid_api_key_error`, `authentication_error`, `not_found_error`, `rate_limit_exceeded_error`, `model_call_error`, `gateway_timeout_error`, `billing_service_unavailable_error`, `INVALID_REQUEST`, `NOT_FOUND`, `INTERNAL_ERROR`, `VALIDATION_FAILED`, `TIER_LIMIT_REACHED`

## Examples

**Request**

```json
{
  "text": "नमस्ते, सर्वम AI में आपका स्वागत है।",
  "language_code": "hi-IN"
}
```

**Response**

```json
{
  "request_id": "20250101_0a1b2c3d-1234-5678-9abc-def012345678",
  "audios": [
    "UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA="
  ]
}
```

**SDK Code**

```typescript
import { SarvamAIClient } from "sarvamai";
import fs from "fs";

const client = new SarvamAIClient({
  apiSubscriptionKey: process.env.SARVAM_API_KEY,
});

const response = await client.textToSpeech.convert({
  text: "नमस्ते, सर्वम AI में आपका स्वागत है।",
  language_code: "hi-IN",
});

const audio = Buffer.from(response.audios.join(""), "base64");
fs.writeFileSync("output.wav", audio);

```

```python
import requests

url = "https://api.sarvam.ai/text-to-speech"

payload = {
    "text": "नमस्ते, सर्वम AI में आपका स्वागत है।",
    "language_code": "hi-IN"
}
headers = {
    "api-subscription-key": "<apiSubscriptionKey>",
    "Content-Type": "application/json"
}

response = requests.post(url, json=payload, headers=headers)

print(response.json())
```

```go
package main

import (
	"fmt"
	"strings"
	"net/http"
	"io"
)

func main() {

	url := "https://api.sarvam.ai/text-to-speech"

	payload := strings.NewReader("{\n  \"text\": \"नमस्ते, सर्वम AI में आपका स्वागत है।\",\n  \"language_code\": \"hi-IN\"\n}")

	req, _ := http.NewRequest("POST", url, payload)

	req.Header.Add("api-subscription-key", "<apiSubscriptionKey>")
	req.Header.Add("Content-Type", "application/json")

	res, _ := http.DefaultClient.Do(req)

	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)

	fmt.Println(res)
	fmt.Println(string(body))

}
```

```ruby
require 'uri'
require 'net/http'

url = URI("https://api.sarvam.ai/text-to-speech")

http = Net::HTTP.new(url.host, url.port)
http.use_ssl = true

request = Net::HTTP::Post.new(url)
request["api-subscription-key"] = '<apiSubscriptionKey>'
request["Content-Type"] = 'application/json'
request.body = "{\n  \"text\": \"नमस्ते, सर्वम AI में आपका स्वागत है।\",\n  \"language_code\": \"hi-IN\"\n}"

response = http.request(request)
puts response.read_body
```

```java
import com.mashape.unirest.http.HttpResponse;
import com.mashape.unirest.http.Unirest;

HttpResponse<String> response = Unirest.post("https://api.sarvam.ai/text-to-speech")
  .header("api-subscription-key", "<apiSubscriptionKey>")
  .header("Content-Type", "application/json")
  .body("{\n  \"text\": \"नमस्ते, सर्वम AI में आपका स्वागत है।\",\n  \"language_code\": \"hi-IN\"\n}")
  .asString();
```

```php
<?php
require_once('vendor/autoload.php');

$client = new \GuzzleHttp\Client();

$response = $client->request('POST', 'https://api.sarvam.ai/text-to-speech', [
  'body' => '{
  "text": "नमस्ते, सर्वम AI में आपका स्वागत है।",
  "language_code": "hi-IN"
}',
  'headers' => [
    'Content-Type' => 'application/json',
    'api-subscription-key' => '<apiSubscriptionKey>',
  ],
]);

echo $response->getBody();
```

```csharp
using RestSharp;

var client = new RestClient("https://api.sarvam.ai/text-to-speech");
var request = new RestRequest(Method.POST);
request.AddHeader("api-subscription-key", "<apiSubscriptionKey>");
request.AddHeader("Content-Type", "application/json");
request.AddParameter("application/json", "{\n  \"text\": \"नमस्ते, सर्वम AI में आपका स्वागत है।\",\n  \"language_code\": \"hi-IN\"\n}", ParameterType.RequestBody);
IRestResponse response = client.Execute(request);
```

```swift
import Foundation

let headers = [
  "api-subscription-key": "<apiSubscriptionKey>",
  "Content-Type": "application/json"
]
let parameters = [
  "text": "नमस्ते, सर्वम AI में आपका स्वागत है।",
  "language_code": "hi-IN"
] as [String : Any]

let postData = JSONSerialization.data(withJSONObject: parameters, options: [])

let request = NSMutableURLRequest(url: NSURL(string: "https://api.sarvam.ai/text-to-speech")! as URL,
                                        cachePolicy: .useProtocolCachePolicy,
                                    timeoutInterval: 10.0)
request.httpMethod = "POST"
request.allHTTPHeaderFields = headers
request.httpBody = postData as Data

let session = URLSession.shared
let dataTask = session.dataTask(with: request as URLRequest, completionHandler: { (data, response, error) -> Void in
  if (error != nil) {
    print(error as Any)
  } else {
    let httpResponse = response as? HTTPURLResponse
    print(httpResponse)
  }
})

dataTask.resume()
```